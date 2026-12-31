/**
 * UserDataStore (plan 2, task 2.2): the local write surface.
 *
 * Guarantees from the spec and plan:
 * - writes that produce an outbox op are ATOMIC: data + op commit in one
 *   transaction, so a failure leaves neither behind (rule: no orphan ops,
 *   no silent data loss);
 * - outbox ops are deduped by opId (re-put replaces, never duplicates);
 * - ackOps removes exactly the acknowledged ops (the sync engine acks only
 *   after the server accepted them - durable hold semantics live in plan 3);
 * - the cursor lives in `meta` and is device-local (never synced/exported).
 */

import { openUserDataDatabase, type UserDataDatabase } from './database.js';
import { compareDecimalStrings } from './decimal.js';
import { UserDataError } from './errors.js';
import {
  bindStoreStorage,
  unbindStoreStorage,
} from './storage/context.js';
import { wrapIdbDatabase } from './storage/idbBackend.js';
import {
  CURSOR_META_KEY,
  GENERATION_META_KEY,
  normalizeSyncState,
  parseCandidates,
  PENDING_TOMBSTONE_CLEANUP_META_KEY,
  RECOVERY_OBSERVED_META_KEY,
  SYNC_STATE_META_KEY,
  type PendingTombstoneCleanup,
  type TombstoneCandidateIdentity,
} from './storage/syncMeta.js';
import type {
  StorageBackend,
  StorageDatabase,
  StorageKey,
  StorageTransaction,
} from './storage/types.js';
import {
  getDefaultProfileIdInStorage,
  markProfilesRecoveryObservedInTx,
  recordRecoveryBoundaryInTx,
  setDefaultProfileIdInStorage,
  stampQueueOrders,
} from './storage/txHelpers.js';

export {
  DEFAULT_PROFILE_META_KEY,
  markProfilesRecoveryObservedInTx,
  mergePendingTombstoneCleanupInTx,
  putOpWithQueueOrder,
  readCursorInTx,
  readGenerationInTx,
  readSyncStateInTx,
  recordAppliedWipeEpochsInTx,
  recordRecoveryBoundaryInTx,
  setCursorInTx,
  setGenerationInTx,
  stampQueueOrders,
} from './storage/txHelpers.js';
export type {
  PendingTombstoneCleanup,
  TombstoneCandidateIdentity,
} from './storage/syncMeta.js';
import { createUuid4, defaultUuid7, resolveCsprngSource } from './uuid.js';
import {
  exportAll as exportAllFn,
  importAll as importAllFn,
} from './export.js';
import { idbKeyFor } from './sync/conflicts.js';

let cachedStoreRandomId: (() => string) | undefined;

/**
 * Memoized default op-id generator (review TRIVIAL-1: same caching pattern
 * as mediaLinks/profiles/torrents). ADR-030 D4.1/F3: shared Chromium-53-safe
 * CSPRNG generator; fail-closed without it (UserDataError INVALID_INPUT).
 */
function defaultStoreRandomId(): string {
  if (cachedStoreRandomId === undefined) {
    cachedStoreRandomId = createUuid4({ randomSource: resolveCsprngSource() });
  }
  return cachedStoreRandomId();
}
import {
  FAMILY_PROFILE_ID,
  progressKey,
  type ContinueItem,
  type Cursor,
  type ExportBundle,
  type HistoryEvent,
  type HistoryPage,
  type OpHold,
  type OutboxOp,
  type OutboxOpInput,
  type PendingReconciliation,
  type Profile,
  type Progress,
  type RejectedLogEntry,
  type SyncState,
  type WatchlistItem,
  type WatchlistStatus,
  type WatchlistWriteInput,
} from './types.js';

export const REJECTED_LOG_META_KEY = 'rejectedLog';
/**
 * Device UUID (v7) record key in `meta` (ADR-030 D3.1): device-local, never
 * synced or exported (`meta` is in DEVICE_LOCAL_STORES); the same UUID means
 * the same logical device (ADR-030 D3.4).
 */
const DEVICE_ID_META_KEY = 'deviceId';
/**
 * DEFAULT_PROFILE_META_KEY is re-exported from storage/txHelpers.js; see the
 * import/export block above.
 */
/**
 * Pending default-profile reconciliation (ADR-030 D2.3/D6.2a): device-local
 * meta, never synced; set when the default profile's creation op is rejected
 * PROFILE_NAME_TAKEN, consumed by resolveReconciliation (Tasks 6-7).
 */
export const PENDING_RECONCILIATION_META_KEY = 'pendingReconciliation';
/**
 * One push round's view of the device state: the pending ops, the cursor and
 * the wipe generation read IN ONE transaction (Greptile P1, PR #48). The
 * three values a push request is built from must describe the SAME moment -
 * see UserDataStore.readPushSnapshot.
 */
export interface PushSnapshot {
  ops: OutboxOp[];
  cursor: number;
  generation: number;
}

/** Rejection log cap: newest entries push the oldest ones out. */
export const REJECTED_LOG_MAX = 50;

/**
 * The profile's locally known data epoch: an existing, non-deleted profile
 * row whose dataEpoch is a string. `undefined` = "epoch not confirmed yet"
 * (row missing, tombstone, or the epoch has not arrived).
 */
function knownProfileEpoch(profile: Profile | undefined): string | undefined {
  if (profile === undefined || profile.deleted === true) {
    return undefined;
  }
  return typeof profile.dataEpoch === 'string' ? profile.dataEpoch : undefined;
}

/** Device-local outbox metadata patches (wire fields are not patchable here). */
export type OutboxOpPatch = Partial<
  Pick<
    OutboxOp,
    | 'attempts'
    | 'nextAttemptAt'
    | 'hold'
    | 'lastError'
    | 'userSaved'
    | 'userSavedEpoch'
    | 'baseSeq'
    | 'consentToken'
    | 'profileDataEpoch'
  >
>;

/** Continue-watching threshold: strictly more than 2% watched (plan 2.3). */
export const CONTINUE_MIN_POSITION_RATIO = 0.02;

/** History retention cap; oldest events are trimmed first (plan 2.3). */
export const DEFAULT_HISTORY_MAX_EVENTS = 5000;

async function acknowledgeCandidateInStorageTx(
  tx: StorageTransaction,
  profileId: string,
  identity: TombstoneCandidateIdentity,
): Promise<void> {
  const row = await tx.get<{ key: string; value?: unknown }>(
    'meta',
    PENDING_TOMBSTONE_CLEANUP_META_KEY,
  );
  if (row === undefined) return;
  const candidates = parseCandidates(
    (row.value as PendingTombstoneCleanup | undefined)?.candidates,
  );
  const current = candidates[profileId];
  if (
    current === undefined ||
    current.boundary !== identity.boundary ||
    current.tombstoneSeq !== identity.tombstoneSeq
  ) {
    return;
  }
  delete candidates[profileId];
  if (Object.keys(candidates).length === 0) {
    await tx.delete('meta', PENDING_TOMBSTONE_CLEANUP_META_KEY);
    return;
  }
  await tx.put('meta', {
    key: PENDING_TOMBSTONE_CLEANUP_META_KEY,
    value: { candidates },
  });
}

/** ADR-039 canonical delete-op: top-level and fields.deleted are true, no intent/revive. */
function deleteTombstoneOp(
  entity: 'history' | 'progress',
  entityKey: string,
  tombstone: HistoryEvent | Progress,
  profileDataEpoch: string | undefined,
  opId: string,
  createdAt: number,
): OutboxOp {
  return {
    opId,
    entity,
    entityKey,
    fields: { ...tombstone },
    deleted: true,
    ...(profileDataEpoch ? { profileDataEpoch } : {}),
    createdAt,
  };
}

function isWatchlistStatus(value: unknown): value is WatchlistStatus {
  return value === 'added' || value === 'watching' || value === 'watched';
}

/** ADR-039 1.5: updatedAt/addedAt are positive safe integers (epoch ms). */
function isValidWatchlistTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** Watchlist row as stored locally; `seq` is sync metadata, never public API. */
type StoredWatchlistRow = WatchlistItem & { seq?: number };

/** Unicode White_Space (same set as Go strings.TrimSpace used by the server). */
function isDeviceNameSpace(code: number): boolean {
  return (
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0b ||
    code === 0x0c ||
    code === 0x0d ||
    code === 0x20 ||
    code === 0x85 ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000
  );
}

function trimDeviceNameSpaces(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && isDeviceNameSpace(value.charCodeAt(start))) {
    start += 1;
  }
  while (end > start && isDeviceNameSpace(value.charCodeAt(end - 1))) {
    end -= 1;
  }
  return value.slice(start, end);
}

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

/** Counts Unicode code points without relying on string iteration. */
function countRunes(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      }
    }
    count += 1;
  }
  return count;
}

/**
 * ADR-039 section 4 canonical history deviceName: trim Unicode spaces, NFC,
 * 1..100 runes, no control characters. Empty, whitespace-only and null mean
 * "no field" (undefined). Invalid values reject DEVICE_NAME_INVALID.
 */
function normalizeHistoryDeviceName(
  value: string | null | undefined,
): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new UserDataError('DEVICE_NAME_INVALID', 'deviceName must be a string or null');
  }
  const normalized = trimDeviceNameSpaces(value).normalize('NFC');
  if (normalized === '') {
    return undefined;
  }
  if (hasControlCharacter(normalized) || countRunes(normalized) > 100) {
    throw new UserDataError(
      'DEVICE_NAME_INVALID',
      'deviceName must be 1-100 runes without control characters',
    );
  }
  return normalized;
}

export interface UserDataStoreOptions {
  /** Platform IDBFactory (injected; tests use fake-indexeddb). */
  factory?: IDBFactory;
  /**
   * Non-IDB storage backend (mobile SQLite in WP4). Pass either `factory` or
   * `storageBackend`, not both. Existing IDB callers keep using `factory`
   * unchanged.
   */
  storageBackend?: StorageBackend;
  /** Epoch-ms clock; injectable for deterministic tests. */
  now?: () => number;
  /** Op id generator; injectable for deterministic tests. */
  randomId?: () => string;
  /**
   * Entity UUID (v7) generator; injected from the composition root; default -
   * UUIDv7 over crypto.getRandomValues, fail-closed when absent (ADR-030 D4.1/F3).
   */
  uuidProvider?: () => string;
  /** History retention cap; default DEFAULT_HISTORY_MAX_EVENTS (5000). */
  historyMaxEvents?: number;
  /**
   * Pre-opened database (injected by the app layer or tests); when present,
   * init() adopts it instead of opening a new connection.
   */
  database?: UserDataDatabase;
}

export class UserDataStore {
  readonly #factory?: IDBFactory;
  readonly #storageBackend?: StorageBackend;
  readonly #now: () => number;
  readonly #randomId: () => string;
  readonly #uuidProvider: () => string;
  readonly #historyMaxEvents: number;
  #database?: UserDataDatabase;
  #storage?: StorageDatabase;
  #initGeneration = 0;
  #pendingInit?: { readonly accountId: string; readonly promise: Promise<void> };

  constructor(opts: UserDataStoreOptions) {
    const hasFactory = opts?.factory !== undefined && opts?.factory !== null;
    const hasBackend = opts?.storageBackend !== undefined;
    if (hasFactory && hasBackend) {
      throw new UserDataError(
        'INVALID_INPUT',
        'pass either factory or storageBackend, not both',
      );
    }
    if (!hasFactory && !hasBackend) {
      throw new UserDataError(
        'INVALID_INPUT',
        'an IDBFactory or storageBackend is required',
      );
    }
    if (hasBackend && opts?.database !== undefined) {
      throw new UserDataError(
        'INVALID_INPUT',
        'a pre-opened IDB database cannot be combined with storageBackend',
      );
    }
    this.#factory = hasFactory ? opts.factory : undefined;
    this.#storageBackend = opts?.storageBackend;
    this.#database = opts.database;
    this.#storage =
      opts.database !== undefined ? wrapIdbDatabase(opts.database) : undefined;
    if (this.#storage !== undefined) {
      bindStoreStorage(this, this.#storage);
    }
    this.#now = opts.now ?? (() => Date.now());
    this.#historyMaxEvents =
      opts.historyMaxEvents ?? DEFAULT_HISTORY_MAX_EVENTS;
    this.#randomId = opts.randomId ?? defaultStoreRandomId;
    // Lazy default (ADR-030 D4.1/F3): throws on the first nextEntityId() call,
    // not at construction - same pattern as the #randomId default above.
    this.#uuidProvider = opts.uuidProvider ?? (() => defaultUuid7()());
  }

  /** Entity UUID (v7) for profile/device ids; see UserDataStoreOptions.uuidProvider. */
  nextEntityId(): string {
    return this.#uuidProvider();
  }

  /**
   * A fresh OUTBOX op id (v4 by default - ADR-030 Q4: opId stays v4, only
   * entity/device UUIDs are v7). Public so reconciliation can queue a
   * replacement op inside its own transaction instead of via enqueue().
   */
  nextOpId(): string {
    return this.#randomId();
  }

  /**
   * Device UUID (v7), device-local (ADR-030 D3.1): generated once via
   * nextEntityId() and persisted in `meta` under DEVICE_ID_META_KEY; never
   * synced or exported. Idempotent - the same UUID means the same logical
   * device (ADR-030 D3.4); a reinstall starts a fresh store and mints a new
   * UUID. Fail-closed: without a CSPRNG the call rejects and nothing is
   * written (ADR-030 D4.1/F3).
   */
  async ensureDeviceId(): Promise<string> {
    const storage = this.#storageDatabase();
    return storage.transaction('meta', 'readwrite', async (tx) => {
      const row = await tx.get<{ key: string; value?: unknown }>(
        'meta',
        DEVICE_ID_META_KEY,
      );
      const existing = row?.value;
      if (typeof existing === 'string') {
        return existing;
      }
      const id = this.nextEntityId();
      await tx.put('meta', { key: DEVICE_ID_META_KEY, value: id });
      return id;
    });
  }

  /** Opens (or re-opens for the same account) the per-account database. */
  async init(accountId: string): Promise<void> {
    if (this.#pendingInit !== undefined) {
      if (this.#pendingInit.accountId === accountId) {
        return this.#pendingInit.promise;
      }
      // Account switch supersedes the pending open; its connection must not be
      // published once it resolves.
      this.close();
    }
    if (this.#storage !== undefined) {
      if (this.#storage.accountId === accountId) {
        return; // idempotent
      }
      this.close();
    }
    const generation = ++this.#initGeneration;
    const promise = this.#openStorage(accountId, generation);
    const pendingInit = { accountId, promise };
    this.#pendingInit = pendingInit;
    try {
      await promise;
    } finally {
      if (this.#pendingInit === pendingInit) {
        this.#pendingInit = undefined;
      }
    }
  }

  async #openStorage(accountId: string, generation: number): Promise<void> {
    let storage: StorageDatabase;
    let database: UserDataDatabase | undefined;
    if (this.#storageBackend !== undefined) {
      storage = await this.#storageBackend.open(accountId);
    } else {
      if (this.#factory === undefined) {
        throw new UserDataError('INVALID_INPUT', 'an IDBFactory is required');
      }
      database = await openUserDataDatabase({
        factory: this.#factory,
        accountId,
      });
      storage = wrapIdbDatabase(database);
    }
    if (generation !== this.#initGeneration) {
      // close() or an account switch superseded this open.
      storage.close();
      return;
    }
    this.#database = database;
    this.#storage = storage;
    bindStoreStorage(this, storage);
  }

  #storageDatabase(): StorageDatabase {
    if (this.#storage === undefined) {
      throw new UserDataError(
        'INVALID_INPUT',
        'store is not initialized; call init(accountId) first',
      );
    }
    return this.#storage;
  }

  get database(): UserDataDatabase {
    if (this.#database === undefined) {
      if (this.#storage !== undefined) {
        throw new UserDataError(
          'INVALID_INPUT',
          'the database getter is only available for IndexedDB stores',
        );
      }
      throw new UserDataError(
        'INVALID_INPUT',
        'store is not initialized; call init(accountId) first',
      );
    }
    return this.#database;
  }

  close(): void {
    this.#initGeneration += 1;
    this.#pendingInit = undefined;
    this.#storage?.close();
    this.#database?.close();
    this.#database = undefined;
    this.#storage = undefined;
    unbindStoreStorage(this);
  }

  /**
   * Atomically writes progress and queues its sync op. `opts.opId` makes the
   * write idempotent: re-putting the same opId replaces the op instead of
   * creating a duplicate (retry safety).
   *
   * The op/record epoch is the EXPLICITLY supplied `value.dataEpoch` when
   * present, otherwise the profile's locally known epoch read INSIDE this
   * write transaction (spec: «локальная запись - текущий известный epoch»).
   * Delayed stamping stays reserved for profiles whose epoch is not confirmed
   * yet (offline creation / mapping confirmation); the push queue never
   * rebases an activity written under an older epoch (CodeRabbit Major,
   * PR #41).
   */
  async putProgress(value: Progress, opts: { opId?: string } = {}): Promise<void> {
    if (value.profileId === FAMILY_PROFILE_ID) {
      throw new UserDataError(
        'PROFILE_FAMILY_READONLY',
        'the family screen is virtual and never stores progress',
      );
    }
    const storage = this.#storageDatabase();
    await storage.transaction(
      ['progress', 'outbox', 'meta', 'profiles'],
      'readwrite',
      async (tx) => {
        const profile = await tx.get<Profile>('profiles', value.profileId);
        const epoch = value.dataEpoch ?? knownProfileEpoch(profile);
        // ADR-039 7.4: an ordinary progress write revives a tombstone by LWW.
        const live: Progress = { ...value };
        delete live.deleted;
        const stamped: Progress =
          epoch !== undefined ? { ...live, dataEpoch: epoch } : live;
        await tx.put('progress', stamped);
        const op: OutboxOp = {
          opId: opts.opId ?? this.#randomId(),
          entity: 'progress',
          entityKey: progressKey(stamped),
          fields: { ...stamped },
          ...(epoch !== undefined ? { profileDataEpoch: epoch } : {}),
          createdAt: this.#now(),
        };
        await stampQueueOrders(tx, [op]);
      },
    );
  }

  /** Queues an arbitrary op (opId/createdAt filled in when omitted). */
  async enqueue(input: OutboxOpInput): Promise<void> {
    if (input.fields?.['profileId'] === FAMILY_PROFILE_ID) {
      throw new UserDataError(
        'PROFILE_FAMILY_READONLY',
        'the family screen is virtual and never owns data',
      );
    }
    const op: OutboxOp = {
      ...input,
      opId: input.opId ?? this.#randomId(),
      createdAt: input.createdAt ?? this.#now(),
    };
    const storage = this.#storageDatabase();
    await storage.transaction(['outbox', 'meta'], 'readwrite', (tx) =>
      stampQueueOrders(tx, [op]),
    );
  }

  /**
   * Reads the pending ops, the cursor and the wipe generation IN ONE
   * transaction (Greptile P1, PR #48): the three values a push request is
   * built from must describe the SAME moment. Separate reads would let a wipe
   * committed by another sync consumer between them pair PRE-wipe ops with
   * the POST-wipe cursor/generation - the server gate only compares
   * generations, so it would accept the mixed batch and resurrect wiped rows.
   * With one transaction the snapshot is pre-wipe OR post-wipe, never mixed:
   * a wipe landing after the snapshot makes the server reject the batch (409
   * FULL_RESYNC_REQUIRED) instead of applying it to the wiped account.
   */
  async readPushSnapshot(limit: number): Promise<PushSnapshot> {
    const storage = this.#storageDatabase();
    return storage.transaction(['outbox', 'meta'], 'readonly', async (tx) => {
      const [ops, cursorRow, generationRow] = await Promise.all([
        tx.getAllByIndex<OutboxOp>('outbox', 'createdAt', undefined, limit),
        tx.get<{ key: string; value?: unknown }>('meta', CURSOR_META_KEY),
        tx.get<{ key: string; value?: unknown }>('meta', GENERATION_META_KEY),
      ]);
      return {
        ops,
        cursor: typeof cursorRow?.value === 'number' ? cursorRow.value : 0,
        generation:
          typeof generationRow?.value === 'number' ? generationRow.value : 0,
      };
    });
  }

  /** Pending ops in creation order, at most `limit`. */
  async pendingOps(limit: number): Promise<OutboxOp[]> {
    const storage = this.#storageDatabase();
    return storage.transaction('outbox', 'readonly', (tx) =>
      tx.getAllByIndex<OutboxOp>('outbox', 'createdAt', undefined, limit),
    );
  }

  /**
   * All outbox op ids currently queued (CodeRabbit Major, PR #55): the push
   * queue re-checks its snapshot against this right before the wire - a
   * concurrent reconciliation can REWRITE (fresh identity) or DROP an op
   * between the snapshot and the send, and a stale snapshot must never go
   * out under the old key. One bounded read-only scan.
   */
  async listOpIds(): Promise<Set<string>> {
    const storage = this.#storageDatabase();
    return storage.transaction('outbox', 'readonly', async (tx) => {
      const keys = await tx.getAllKeys('outbox');
      return new Set(keys.map((key) => String(key)));
    });
  }

  /**
   * Number of ops currently queued in the outbox, INCLUDING durable holds
   * (a held op is undelivered): the logout backup decision must see
   * "remaining work" instead of an empty queue while holds are unresolved.
   * Same outbox access as listOpIds, allocation-free count.
   */
  async countOutbox(): Promise<number> {
    const storage = this.#storageDatabase();
    return storage.transaction('outbox', 'readonly', (tx) =>
      tx.count('outbox'),
    );
  }

  /**
   * Deletes exactly the acknowledged ops. The sync engine calls this only
   * after the server accepted them; anything else stays for retry.
   */
  async ackOps(opIds: readonly string[]): Promise<void> {
    const storage = this.#storageDatabase();
    await storage.transaction('outbox', 'readwrite', async (tx) => {
      for (const opId of opIds) {
        await tx.delete('outbox', opId);
      }
    });
  }

  // ---------- task 3.1: sync state and outbox op metadata ----------

  /** Device sync state (queue counter + recovery boundaries; persistent). */
  async getSyncState(): Promise<SyncState> {
    const storage = this.#storageDatabase();
    const record = await storage.transaction('meta', 'readonly', (tx) =>
      tx.get<{ key: string; value: unknown }>('meta', SYNC_STATE_META_KEY),
    );
    return normalizeSyncState(record);
  }

  /** Marks sent ops in-flight so local writes never mutate a snapshot on the wire. */
  async setOpsInFlight(opIds: readonly string[], inFlight: boolean): Promise<void> {
    const storage = this.#storageDatabase();
    await storage.transaction('outbox', 'readwrite', async (tx) => {
      for (const opId of opIds) {
        const op = await tx.get<OutboxOp>('outbox', opId);
        if (op === undefined) continue;
        if (inFlight) {
          op.inFlight = true;
        } else {
          delete op.inFlight;
        }
        await tx.put('outbox', op);
      }
    });
  }

  /** Rebinds pending watchlist edits of one item to the seq an earlier op got. */
  async rebasePendingWatchlist(
    entityKey: string,
    fromBaseSeq: number | undefined,
    nextSeq: number,
  ): Promise<void> {
    const storage = this.#storageDatabase();
    await storage.transaction('outbox', 'readwrite', async (tx) => {
      const ops = await tx.getAll<OutboxOp>('outbox');
      for (const op of ops) {
        if (
          op.entity === 'watchlist' &&
          op.entityKey === entityKey &&
          op.inFlight !== true &&
          op.baseSeq === fromBaseSeq
        ) {
          op.baseSeq = nextSeq;
          await tx.put('outbox', op);
        }
      }
    });
  }

  /**
   * Records a recovery boundary at the recovery pull/bootstrap (spec rule
   * 16): the boundary is the NEXT queue position, so ops with queueOrder
   * below it were written BEFORE the recovery (pre-recovery offline edits)
   * and ops at/after it were written after. The boundary is a persistent
   * counter value, not a clock, and survives app restarts.
   */
  async recordRecoveryBoundary(): Promise<void> {
    const storage = this.#storageDatabase();
    await storage.transaction('meta', 'readwrite', (tx) =>
      recordRecoveryBoundaryInTx(tx),
    );
  }

  /**
   * Merges a device-local metadata patch into an outbox op. An explicit
   * `undefined` value clears the field (e.g. releasing a hold). A missing
   * op is a no-op (it may already have been acked).
   */
  async updateOutboxOp(opId: string, patch: OutboxOpPatch): Promise<void> {
    const storage = this.#storageDatabase();
    await storage.transaction('outbox', 'readwrite', async (tx) => {
      const op = await tx.get<OutboxOp>('outbox', opId);
      if (op === undefined) return;
      const target = op as unknown as Record<string, unknown>;
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) {
          delete target[key];
        } else {
          target[key] = value;
        }
      }
      await tx.put('outbox', op);
    });
  }

  /**
   * Attaches a fresh user consent token (POST /v1/sync/consent) to a held op
   * and releases the PROFILE_VISIBLE_REQUIRES_CONSENT hold (rule 15).
   */
  async attachConsentToken(opId: string, token: string): Promise<void> {
    await this.updateOutboxOp(opId, { consentToken: token, hold: undefined });
  }

  /**
   * Releases a DEVICE_UNKNOWN hold after the device registration succeeded
   * (ADR-030 D5.2/F4): the next push round sends the op again. Mirrors
   * attachConsentToken's hold release; a missing op is a no-op.
   */
  async releaseDeviceHold(opId: string): Promise<void> {
    await this.updateOutboxOp(opId, { hold: undefined });
  }

  /**
   * Releases EVERY DEVICE_UNKNOWN hold currently queued (ADR-030 D5.2/F4):
   * the caller invokes this once a successful device registration is known,
   * and the next push round sends the held ops. Sweeps the WHOLE outbox in
   * one readwrite transaction - no paging window, so no op is left held behind
   * the sweep (Greptile PR #73). Other hold kinds (consent) and missing ops
   * are untouched no-ops. Returns the number of holds cleared. Idempotent.
   */
  async releaseDeviceHolds(): Promise<number> {
    const storage = this.#storageDatabase();
    return storage.transaction('outbox', 'readwrite', async (tx) => {
      const ops = await tx.getAll<OutboxOp>('outbox');
      let released = 0;
      for (const op of ops) {
        if (op.hold !== 'deviceUnknown') continue;
        // Same clear semantics as updateOutboxOp: delete the key.
        const target = op as unknown as Record<string, unknown>;
        delete target.hold;
        await tx.put('outbox', op);
        released += 1;
      }
      return released;
    });
  }

  // ---------- ADR-030 D2.3: default profile + pending reconciliation (meta, device-local) ----------

  /** Id of the device default profile (meta `defaultProfileId`; never synced). */
  async getDefaultProfileId(): Promise<string | undefined> {
    return getDefaultProfileIdInStorage(this.#storageDatabase());
  }

  /** Stamps the device default profile id (idempotent; ADR-030 D2.3). */
  async setDefaultProfileId(profileId: string): Promise<void> {
    await setDefaultProfileIdInStorage(this.#storageDatabase(), profileId);
  }

  /** Pending default-profile reconciliation, or undefined when none (meta, device-local). */
  async getPendingReconciliation(): Promise<PendingReconciliation | undefined> {
    const storage = this.#storageDatabase();
    const record = await storage.transaction('meta', 'readonly', (tx) =>
      tx.get<{ key: string; value?: unknown }>(
        'meta',
        PENDING_RECONCILIATION_META_KEY,
      ),
    );
    const value = record?.value;
    return typeof value === 'object' && value !== null
      ? (value as PendingReconciliation)
      : undefined;
  }

  /** Records (or overwrites) the pending reconciliation for one op (D6.2a). */
  async setPendingReconciliation(pending: PendingReconciliation): Promise<void> {
    const storage = this.#storageDatabase();
    await storage.transaction('meta', 'readwrite', (tx) =>
      tx.put('meta', {
        key: PENDING_RECONCILIATION_META_KEY,
        value: pending,
      }),
    );
  }

  /** Clears the pending reconciliation (consumed by resolveReconciliation). */
  async clearPendingReconciliation(): Promise<void> {
    const storage = this.#storageDatabase();
    await storage.transaction('meta', 'readwrite', (tx) =>
      tx.delete('meta', PENDING_RECONCILIATION_META_KEY),
    );
  }

  /**
   * Holds a rejected default-profile creation op for reconciliation AND
   * records the pending decision in ONE transaction (Greptile P1 /
   * CodeRabbit Major, PR #55): separate writes could strand a held op
   * without a pending record (later pushes skip it and resolveReconciliation
   * refuses to run), or record a pending for an op already acked mid-request.
   * The op is re-checked INSIDE the transaction; a missing op writes neither
   * record and returns false - the caller reports the hold only after this
   * commit, so a failed write leaves the op eligible for retry.
   */
  async holdForReconciliation(
    opId: string,
    pending: PendingReconciliation,
    lastError: string,
  ): Promise<boolean> {
    const storage = this.#storageDatabase();
    return storage.transaction(
      ['outbox', 'meta'],
      'readwrite',
      async (tx) => {
        const op = await tx.get<OutboxOp>('outbox', opId);
        if (op === undefined) {
          return false; // gone (acked concurrently): neither record is written
        }
        await tx.put('outbox', { ...op, hold: 'reconciliation', lastError });
        await tx.put('meta', {
          key: PENDING_RECONCILIATION_META_KEY,
          value: pending,
        });
        return true;
      },
    );
  }

  /**
   * Explicit user resolution of a durable hold (rule 16): 'discard' removes
   * the op; 'keep' releases the hold and marks the offline value as
   * user-saved so later conflicts are deferred to explicit resolution
   * instead of being overwritten silently.
   *
   * The keep decision is BOUND to the profile generation observed at approval
   * (`userSavedEpoch`): a later deletion + revival with a NEWER epoch
   * re-holds the op instead of stamping it with the newer generation
   * (CodeRabbit Major, PR #41 round 13 - that would bypass the
   * observed-deletion check). An epoch-scoped op whose generation is NOT
   * known at approval stays held: the approval cannot be bound to a
   * generation the user never saw, so the user decides again once the epoch
   * is observed (CodeRabbit Major, PR #41 round 14). An approved epoch-scoped
   * op is stamped with the approved epoch (spec rule 16 «сохранить»: the kept
   * record is stamped with the restored profile's epoch E), including ops
   * that already carried an epoch - a later push never re-stamps them
   * automatically (CodeRabbit Major, PR #41 round 14).
   */
  async resolveHeldOp(opId: string, resolution: 'keep' | 'discard'): Promise<void> {
    if (resolution === 'discard') {
      await this.ackOps([opId]);
      return;
    }
    const op = await this.#getOutboxOp(opId);
    if (op === undefined) {
      return; // already acked
    }
    const profileId = op.fields['profileId'];
    const epoch =
      typeof profileId === 'string' && profileId !== ''
        ? await this.getProfileDataEpoch(profileId)
        : undefined;
    const epochScoped = op.entity === 'progress' || op.entity === 'history';
    if (epochScoped && epoch === undefined) {
      return; // generation unknown: the op stays held for a new decision
    }
    const patch: OutboxOpPatch = { hold: undefined, userSaved: true };
    if (epoch !== undefined) {
      patch.userSavedEpoch = epoch;
      if (epochScoped) {
        patch.profileDataEpoch = epoch;
      }
    }
    await this.updateOutboxOp(opId, patch);
    if (epochScoped && epoch !== undefined) {
      // Spec rule 16 «сохранить»: the kept activity row survives the wipe for
      // the approved epoch (CodeRabbit follow-up, PR #41 round 14).
      await this.#preserveKeptActivity(op, epoch);
    }
  }

  /** The raw outbox op (undefined when already acked). */
  async #getOutboxOp(opId: string): Promise<OutboxOp | undefined> {
    const storage = this.#storageDatabase();
    return storage.transaction('outbox', 'readonly', (tx) =>
      tx.get<OutboxOp>('outbox', opId),
    );
  }

  /**
   * Preserves the kept activity row at the approved epoch (spec rule 16
   * «сохранить», CodeRabbit follow-up PR #41 round 14): a row the wipe
   * already removed is RESTORED from the op with the approved epoch; an
   * existing row holding a NEWER (or equal) generation is PRESERVED
   * untouched - a newer server version is never overwritten; an older or
   * epoch-less row keeps its content but is stamped with the approved epoch
   * so the cleanup for E preserves it.
   */
  async #preserveKeptActivity(op: OutboxOp, epoch: string): Promise<void> {
    const storeName = op.entity === 'progress' ? 'progress' : 'history';
    const key = idbKeyFor(op.entity, op.entityKey) as StorageKey;
    const storage = this.#storageDatabase();
    await storage.transaction(storeName, 'readwrite', async (tx) => {
      const row = await tx.get<Record<string, unknown>>(storeName, key);
      if (row === undefined) {
        await tx.put(storeName, { ...op.fields, dataEpoch: epoch });
        return;
      }
      const rowEpoch = row['dataEpoch'];
      if (
        typeof rowEpoch === 'string' &&
        /^\d+$/.test(rowEpoch) &&
        /^\d+$/.test(epoch)
      ) {
        if (compareDecimalStrings(rowEpoch, epoch) >= 0) {
          return; // newer/equal generation: preserve the server version
        }
      } else if (
        typeof rowEpoch === 'string' &&
        rowEpoch !== '' &&
        rowEpoch !== epoch
      ) {
        return; // opaque epoch: never overwrite on a guess
      }
      await tx.put(storeName, { ...row, dataEpoch: epoch });
    });
  }

  /**
   * Holds an outbox op for a new explicit decision ONLY if its rule-16
   * approval is unchanged since the caller's snapshot (CodeRabbit Minor, PR
   * #41 round 15): engine coalescing does not serialize resolveHeldOp with
   * push, so a keep approval completed AFTER the push snapshot (userSavedEpoch
   * changed) must not be overwritten by the stale generation check. Returns
   * true when the hold was written (the caller reports it as a new hold).
   */
  async holdOpForNewDecision(
    opId: string,
    hold: OpHold,
    snapshotApprovalEpoch: string | undefined,
  ): Promise<boolean> {
    const storage = this.#storageDatabase();
    return storage.transaction('outbox', 'readwrite', async (tx) => {
      const op = await tx.get<OutboxOp>('outbox', opId);
      if (
        op === undefined ||
        op.userSavedEpoch !== snapshotApprovalEpoch ||
        op.hold === hold
      ) {
        return false; // gone / approval changed / already held: keep the newer decision
      }
      await tx.put('outbox', { ...op, hold });
      return true;
    });
  }

  /**
   * The profile's data epoch, IF it is locally known: returned only for an
   * existing, non-deleted profile row whose dataEpoch is a string.
   * `undefined` means "epoch not confirmed yet" (the row is missing, a
   * tombstone, or the epoch has not arrived) - the push queue uses this to
   * hold progress/history ops instead of pushing them without the epoch the
   * server requires (spec «Прогресс/история»: PROFILE_DATA_EPOCH_REQUIRED).
   */
  async getProfileDataEpoch(profileId: string): Promise<string | undefined> {
    const storage = this.#storageDatabase();
    const profile = await storage.transaction('profiles', 'readonly', (tx) =>
      tx.get<Profile>('profiles', profileId),
    );
    return knownProfileEpoch(profile);
  }

  /**
   * True when the profile row EXISTS locally, is NOT tombstoned, and its
   * dataEpoch is NOT confirmed yet (CodeRabbit Major, PR #55): the push
   * queue keeps profile-dependent ops (watchlist/favorites/ratings/prefs/
   * lists - writes the server accepts WITHOUT an epoch) OUT of the wire
   * until the epoch arrives. A rejected default-profile creation is
   * answered per-op, so a dependent op sent in the same batch would be
   * committed server-side under the local UUID and acked locally - the
   * reconciliation (map) could then never re-key it.
   *
   * A MISSING row is NOT "awaiting": ops under an unknown profileId can
   * never be re-keyed by reconciliation (the local default profile row
   * always exists while its creation op is unacked), and holding them
   * would strand them forever. Tombstoned rows are not awaiting either -
   * their queued deletion ops must reach the server.
   */
  async isProfileAwaitingEpoch(profileId: string): Promise<boolean> {
    const storage = this.#storageDatabase();
    const profile = await storage.transaction('profiles', 'readonly', (tx) =>
      tx.get<Profile>('profiles', profileId),
    );
    return (
      profile !== undefined &&
      profile.deleted !== true &&
      typeof profile.dataEpoch !== 'string'
    );
  }

  /** Records a deletion/wipe observation for one profile (persistent meta). */
  async markProfileRecoveryObserved(profileId: string): Promise<void> {
    const storage = this.#storageDatabase();
    await storage.transaction('meta', 'readwrite', (tx) =>
      markProfilesRecoveryObservedInTx(tx, [profileId]),
    );
  }

  /** Profile ids whose deletion/wipe this device observed (persistent). */
  async listRecoveryObservedProfiles(): Promise<Set<string>> {
    const storage = this.#storageDatabase();
    const row = await storage.transaction('meta', 'readonly', (tx) =>
      tx.get<{ key: string; value?: unknown }>(
        'meta',
        RECOVERY_OBSERVED_META_KEY,
      ),
    );
    return this.#observedSet(row);
  }

  /**
   * True when the push queue must NOT auto-stamp an epoch-less op for this
   * profile (spec rule 16: «если удаление обнаружено ... op'и, созданные до
   * удаления, автоматически не штампуются»): the deletion/wipe was observed
   * (persistent marker), or the live profile row still carries the wipe
   * marker `progressHistoryWiped`. Ops of blocked profiles stay held for the
   * explicit keep/discard choice; an explicitly saved op (`userSaved`, set by
   * the resolution flow) is the user's own decision and is exempt.
   */
  async isEpochStampBlocked(profileId: string): Promise<boolean> {
    const storage = this.#storageDatabase();
    return storage.transaction(
      ['meta', 'profiles'],
      'readonly',
      async (tx) => {
        const [row, profile] = await Promise.all([
          tx.get<{ key: string; value?: unknown }>(
            'meta',
            RECOVERY_OBSERVED_META_KEY,
          ),
          tx.get<Record<string, unknown>>('profiles', profileId),
        ]);
        if (this.#observedSet(row).has(profileId)) {
          return true;
        }
        return profile?.['progressHistoryWiped'] === true;
      },
    );
  }

  /**
   * True when the profile is terminally deleted: the row is missing or a
   * tombstone. A restored (revived) row - including one carrying the wipe
   * marker `progressHistoryWiped` - returns false: its pending ops go through
   * the explicit keep/discard (STALE_EPOCH) flow instead of the tombstone
   * cleanup (spec rule 16: «если профиль восстановлен (wipe-маркер) -
   * pending progress/history op'и профиля удерживаются и не удаляются»).
   */
  async isProfileDeleted(profileId: string): Promise<boolean> {
    const storage = this.#storageDatabase();
    const profile = await storage.transaction('profiles', 'readonly', (tx) =>
      tx.get<Profile>('profiles', profileId),
    );
    return profile === undefined || profile.deleted === true;
  }

  /**
   * Rule-16 tombstone cleanup (CodeRabbit Minor, PR #41): after a pull run
   * CONFIRMS a profile is terminally deleted (still a tombstone after full
   * pagination AND a confirming pull), removes its pending progress/history
   * ops queued at or before `maxQueueOrder` - the profile's OWN recovery
   * boundary, fixed at the start of the pull that first delivered its
   * tombstone (the profile is deleted; its unsynced data is never revived).
   * Ops written after that boundary stay in the outbox for the explicit
   * keep/discard choice (spec: «op'и, записанные после начала первого pull
   * ... очисткой не удаляются»).
   *
   * The profile liveness check runs INSIDE the same transaction as the outbox
   * cleanup (CodeRabbit Major, PR #41): a concurrent importAll between a
   * separate check and this transaction could revive the profile, and the
   * cleanup would then delete the revived profile's pending activity.
   * Returns the number of removed ops (0 when the profile is alive).
   *
   * `identity` (CodeRabbit Minor + follow-up, PR #41 round 9): the candidate's
   * {boundary, tombstoneSeq}. When supplied, the stored identity is verified
   * BEFORE any op deletion - a mismatch (a NEWER candidate committed by another
   * overlapping run in between) removes NOTHING and acknowledges NOTHING - and
   * the matching candidate is acknowledged IN THE SAME TRANSACTION as the
   * cleanup.
   */
  async deleteProfileOpsForConfirmedDeletion(
    profileId: string,
    maxQueueOrder: number,
    identity?: TombstoneCandidateIdentity,
  ): Promise<number> {
    const storage = this.#storageDatabase();
    return storage.transaction(
      ['profiles', 'outbox', 'meta'],
      'readwrite',
      async (tx) => {
        const profile = await tx.get<Profile>('profiles', profileId);
        if (profile !== undefined && profile.deleted !== true) {
          return 0; // alive/revived: keep every op (explicit keep/discard choice)
        }
        if (identity !== undefined) {
          const row = await tx.get<{ key: string; value?: unknown }>(
            'meta',
            PENDING_TOMBSTONE_CLEANUP_META_KEY,
          );
          const candidates = parseCandidates(
            (row?.value as PendingTombstoneCleanup | undefined)?.candidates,
          );
          const current = candidates[profileId];
          if (
            current === undefined ||
            current.boundary !== identity.boundary ||
            current.tombstoneSeq !== identity.tombstoneSeq
          ) {
            return 0; // a newer candidate owns this profile: nothing touched
          }
        }
        const ops = await tx.getAll<OutboxOp>('outbox');
        let removed = 0;
        for (const op of ops) {
          if (
            (op.entity === 'progress' || op.entity === 'history') &&
            op.fields['profileId'] === profileId &&
            (op.queueOrder ?? Number.POSITIVE_INFINITY) <= maxQueueOrder
          ) {
            await tx.delete('outbox', op.opId);
            removed += 1;
          }
        }
        if (identity !== undefined) {
          await acknowledgeCandidateInStorageTx(tx, profileId, identity);
        }
        return removed;
      },
    );
  }

  /**
   * Reads the persisted rule-16 pending tombstone cleanup candidates
   * (per-profile {boundary, tombstoneSeq} identities), or undefined when none
   * are pending. A pull retry resumes with the persisted boundaries so a
   * transport failure between pages cannot lose them (CodeRabbit Minor, PR #41).
   */
  async getPendingTombstoneCleanup(): Promise<PendingTombstoneCleanup | undefined> {
    const storage = this.#storageDatabase();
    const row = await storage.transaction('meta', 'readonly', (tx) =>
      tx.get<{ key: string; value?: unknown }>(
        'meta',
        PENDING_TOMBSTONE_CLEANUP_META_KEY,
      ),
    );
    const candidates = parseCandidates(
      (row?.value as PendingTombstoneCleanup | undefined)?.candidates,
    );
    if (Object.keys(candidates).length === 0) {
      return undefined;
    }
    return { candidates };
  }

  /**
   * Identity-verified acknowledgement of ONE rule-16 cleanup candidate
   * (CodeRabbit Minor + follow-up, PR #41 round 9): used for a candidate
   * confirmed ALIVE (no ops to clean). Removes the candidate only when its
   * stored identity (boundary AND tombstone seq) still equals the processed
   * one - a newer candidate committed by another overlapping run survives
   * (acknowledgeCandidateInTx).
   */
  async removePendingTombstoneCandidate(
    profileId: string,
    identity: TombstoneCandidateIdentity,
  ): Promise<void> {
    const storage = this.#storageDatabase();
    await storage.transaction('meta', 'readwrite', (tx) =>
      acknowledgeCandidateInStorageTx(tx, profileId, identity),
    );
  }

  #observedSet(row: { key: string; value?: unknown } | undefined): Set<string> {
    const value = row?.value;
    if (!Array.isArray(value)) {
      return new Set();
    }
    return new Set(value.filter((p): p is string => typeof p === 'string'));
  }

  /** Appends an entry to the bounded persistent rejection log (newest first). */
  async logRejection(entry: RejectedLogEntry): Promise<void> {
    const storage = this.#storageDatabase();
    await storage.transaction('meta', 'readwrite', async (tx) => {
      const row = await tx.get<{ key: string; value?: unknown }>(
        'meta',
        REJECTED_LOG_META_KEY,
      );
      const previous = Array.isArray(row?.value)
        ? (row.value as RejectedLogEntry[])
        : [];
      await tx.put('meta', {
        key: REJECTED_LOG_META_KEY,
        value: [entry, ...previous].slice(0, REJECTED_LOG_MAX),
      });
    });
  }

  /** The persistent rejection log, newest first (capped). */
  async listRejectedLog(): Promise<RejectedLogEntry[]> {
    const storage = this.#storageDatabase();
    const record = await storage.transaction('meta', 'readonly', (tx) =>
      tx.get<{ key: string; value?: unknown }>('meta', REJECTED_LOG_META_KEY),
    );
    const value = record?.value;
    return Array.isArray(value) ? (value as RejectedLogEntry[]) : [];
  }

  /** Last applied server seq (device-local). */
  async getCursor(): Promise<Cursor> {
    const storage = this.#storageDatabase();
    const record = await storage.transaction('meta', 'readonly', (tx) =>
      tx.get<{ key: string; value: number }>('meta', CURSOR_META_KEY),
    );
    return record?.value ?? 0;
  }

  async setCursor(seq: number): Promise<void> {
    const storage = this.#storageDatabase();
    await storage.transaction('meta', 'readwrite', (tx) =>
      tx.put('meta', { key: CURSOR_META_KEY, value: seq }),
    );
  }

  /**
   * Last wipe_generation observed by this device (ADR-029, device-local
   * server state next to the cursor). The sync flows send it with every
   * push/pull; a bootstrap/pull response moves it (atomically with the
   * cursor), a push response never does (the gate guarantees request ==
   * response; persisting it without the applied snapshot would mask a wipe).
   */
  async getGeneration(): Promise<number> {
    const storage = this.#storageDatabase();
    const record = await storage.transaction('meta', 'readonly', (tx) =>
      tx.get<{ key: string; value: number }>('meta', GENERATION_META_KEY),
    );
    return record?.value ?? 0;
  }

  async setGeneration(generation: number): Promise<void> {
    const storage = this.#storageDatabase();
    await storage.transaction('meta', 'readwrite', (tx) =>
      tx.put('meta', { key: GENERATION_META_KEY, value: generation }),
    );
  }

  // ---------- task 2.3: continue watching and history ----------

  /**
   * Appends a history event and queues its sync op atomically, then trims
   * the store to `historyMaxEvents` (oldest first) IN THE SAME transaction -
   * a failed write leaves neither event nor op, and trimming never races the
   * append. Progress aggregates live in a separate store and are untouched.
   *
   * Epoch rule as in putProgress: the explicit `event.dataEpoch` wins,
   * otherwise the profile's locally known epoch is read inside this write
   * transaction and stamped on the event + op (CodeRabbit Major, PR #41).
   */
  async addHistory(event: HistoryEvent): Promise<void> {
    if (typeof event?.eventId !== 'string' || event.eventId.trim() === '') {
      throw new UserDataError('INVALID_INPUT', 'history event requires an eventId');
    }
    if (typeof event?.profileId !== 'string' || event.profileId.trim() === '') {
      throw new UserDataError('INVALID_INPUT', 'history event requires a profileId');
    }
    if (event.profileId === FAMILY_PROFILE_ID) {
      throw new UserDataError(
        'PROFILE_FAMILY_READONLY',
        'the family screen is virtual and never stores history',
      );
    }
    // ADR-039 4: normalize deviceName before storing the row and its op.
    const deviceName = normalizeHistoryDeviceName(event.deviceName);
    // New history events are live; tombstones exist only via deleteHistory.
    const live: HistoryEvent = { ...event };
    delete live.deleted;
    if (deviceName === undefined) {
      delete live.deviceName;
    } else {
      live.deviceName = deviceName;
    }
    const storage = this.#storageDatabase();
    await storage.transaction(
      ['history', 'outbox', 'meta', 'profiles'],
      'readwrite',
      async (tx) => {
        const profile = await tx.get<Profile>('profiles', event.profileId);
        const epoch = event.dataEpoch ?? knownProfileEpoch(profile);
        const stamped: HistoryEvent =
          epoch !== undefined ? { ...live, dataEpoch: epoch } : live;
        await tx.put('history', stamped);
        const op: OutboxOp = {
          opId: this.#randomId(),
          entity: 'history',
          entityKey: event.eventId,
          fields: { ...stamped },
          ...(epoch !== undefined ? { profileDataEpoch: epoch } : {}),
          createdAt: this.#now(),
        };
        await stampQueueOrders(tx, [op]);
        // Trim inside the transaction: the index read reflects this tx's
        // own writes, and the deletes share the same atomic commit.
        const listing = await tx.getAllByIndex<HistoryEvent>(
          'history',
          'startedAt',
        );
        const excess = listing.length - this.#historyMaxEvents;
        if (excess > 0) {
          for (const eventId of listing
            .slice(0, excess)
            .map((e) => e.eventId)) {
            await tx.delete('history', eventId);
          }
        }
      },
    );
  }

  /**
   * ADR-039: tombstones one live history event and queues its canonical
   * delete-op (top-level `deleted: true`, full row in `fields` with
   * `deleted: true`, no intent/revive). The row stays locally as a tombstone
   * until pull/clear; already tombstoned events are a no-op.
   */
  async deleteHistory(eventId: string, opts: { opId?: string } = {}): Promise<void> {
    if (typeof eventId !== 'string' || eventId.trim() === '') {
      throw new UserDataError('INVALID_INPUT', 'history event requires an eventId');
    }
    const storage = this.#storageDatabase();
    const missing = await storage.transaction(
      ['history', 'outbox', 'meta', 'profiles'],
      'readwrite',
      async (tx) => {
        const row = await tx.get<HistoryEvent>('history', eventId);
        if (row === undefined) return true;
        if (row.deleted === true) return false;
        const profile = await tx.get<Profile>('profiles', row.profileId);
        const epoch = row.dataEpoch ?? knownProfileEpoch(profile);
        const tombstone: HistoryEvent = { ...row, deleted: true };
        await tx.put('history', tombstone);
        await stampQueueOrders(tx, [
          deleteTombstoneOp(
            'history',
            row.eventId,
            tombstone,
            epoch,
            opts.opId ?? this.#randomId(),
            this.#now(),
          ),
        ]);
        return false;
      },
    );
    if (missing) {
      throw new UserDataError('INVALID_INPUT', 'history event not found');
    }
  }

  /**
   * ADR-039: tombstones one live progress row and queues its canonical
   * delete-op (top-level `deleted: true`, full row in `fields` with
   * `deleted: true`, no intent/revive). Already tombstoned rows are a no-op.
   */
  async deleteProgress(
    key: Pick<Progress, 'profileId' | 'mediaType' | 'tmdbId' | 'season' | 'episode'>,
    opts: { opId?: string } = {},
  ): Promise<void> {
    if (typeof key.profileId !== 'string' || key.profileId.trim() === '') {
      throw new UserDataError('INVALID_INPUT', 'progress requires a profileId');
    }
    if (key.profileId === FAMILY_PROFILE_ID) {
      throw new UserDataError(
        'PROFILE_FAMILY_READONLY',
        'the family screen is virtual and never stores progress',
      );
    }
    const idbKey: StorageKey = [
      key.profileId,
      key.mediaType,
      key.tmdbId,
      key.season,
      key.episode,
    ];
    const storage = this.#storageDatabase();
    const missing = await storage.transaction(
      ['progress', 'outbox', 'meta', 'profiles'],
      'readwrite',
      async (tx) => {
        const row = await tx.get<Progress>('progress', idbKey);
        if (row === undefined) return true;
        if (row.deleted === true) return false;
        const profile = await tx.get<Profile>('profiles', row.profileId);
        const epoch = row.dataEpoch ?? knownProfileEpoch(profile);
        const tombstone: Progress = { ...row, deleted: true };
        await tx.put('progress', tombstone);
        await stampQueueOrders(tx, [
          deleteTombstoneOp(
            'progress',
            progressKey(row),
            tombstone,
            epoch,
            opts.opId ?? this.#randomId(),
            this.#now(),
          ),
        ]);
        return false;
      },
    );
    if (missing) {
      throw new UserDataError('INVALID_INPUT', 'progress not found');
    }
  }

  /**
   * ADR-039 «Очистить историю» for one profile: atomically tombstones every
   * LIVE history and progress row of the profile and queues one canonical
   * delete-op per row. Already tombstoned rows are skipped; other profiles
   * and the outbox are untouched.
   */
  async clearHistory(profileId: string): Promise<void> {
    if (typeof profileId !== 'string' || profileId.trim() === '') {
      throw new UserDataError('INVALID_INPUT', 'clearHistory requires a profileId');
    }
    if (profileId === FAMILY_PROFILE_ID) {
      throw new UserDataError(
        'PROFILE_FAMILY_READONLY',
        'the family screen is virtual and never stores history',
      );
    }
    const storage = this.#storageDatabase();
    await storage.transaction(
      ['history', 'progress', 'outbox', 'meta', 'profiles'],
      'readwrite',
      async (tx) => {
        const profile = await tx.get<Profile>('profiles', profileId);
        const fallbackEpoch = knownProfileEpoch(profile);
        const [historyRows, progressRows] = await Promise.all([
          tx.getAllByIndex<HistoryEvent>('history', 'byProfile', profileId),
          tx.getAllByIndex<Progress>('progress', 'byProfile', profileId),
        ]);
        const ops: OutboxOp[] = [];
        for (const row of historyRows) {
          if (row.deleted === true) continue;
          const tombstone: HistoryEvent = { ...row, deleted: true };
          await tx.put('history', tombstone);
          ops.push(
            deleteTombstoneOp(
              'history',
              row.eventId,
              tombstone,
              row.dataEpoch ?? fallbackEpoch,
              this.#randomId(),
              this.#now(),
            ),
          );
        }
        for (const row of progressRows) {
          if (row.deleted === true) continue;
          const tombstone: Progress = { ...row, deleted: true };
          await tx.put('progress', tombstone);
          ops.push(
            deleteTombstoneOp(
              'progress',
              progressKey(row),
              tombstone,
              row.dataEpoch ?? fallbackEpoch,
              this.#randomId(),
              this.#now(),
            ),
          );
        }
        await stampQueueOrders(tx, ops);
      },
    );
  }

  /**
   * "Продолжить просмотр": progress records with positionMs > 2% of
   * durationMs and completed = false. Series collapse to their latest
   * eligible episode; results sort by updatedAt desc. Tombstoned rows
   * (deleted profiles, plan 2.5; ADR-039 progress delete-op) are excluded;
   * `opts.profileId` scopes the selection to one profile.
   */
  async listContinueWatching(
    limit: number,
    opts: { profileId?: string } = {},
  ): Promise<ContinueItem[]> {
    const storage = this.#storageDatabase();
    const rows = await storage.transaction('progress', 'readonly', (tx) =>
      tx.getAll<Progress>('progress'),
    );

    const eligible = rows.filter(
      (p) =>
        p.deleted !== true &&
        (opts.profileId === undefined || p.profileId === opts.profileId) &&
        p.durationMs > 0 &&
        !p.completed &&
        p.positionMs > p.durationMs * CONTINUE_MIN_POSITION_RATIO,
    );
    const best = new Map<string, Progress>();
    for (const p of eligible) {
      const key = `${p.profileId}|${p.mediaType}|${String(p.tmdbId)}`;
      const current = best.get(key);
      if (current === undefined || isLaterEpisode(p, current)) {
        best.set(key, p);
      }
    }
    return [...best.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit)
      .map((p) => ({ ...p }));
  }

  /**
   * History newest-first. `page` is a startedAt cursor (exclusive; 0 = from
   * the newest); `nextCursor` continues the walk and is null on the last
   * page. `opts.profileId` scopes the selection to one profile. Tombstoned
   * rows are excluded. History is capped (historyMaxEvents), so an indexed
   * scan is bounded and deterministic.
   */
  async listHistory(
    page: Cursor,
    limit: number,
    opts: { profileId?: string } = {},
  ): Promise<HistoryPage> {
    const storage = this.#storageDatabase();
    const rows = await storage.transaction('history', 'readonly', (tx) =>
      tx.getAllByIndex<HistoryEvent>('history', 'startedAt'),
    );

    const visible = rows.filter(
      (e) =>
        e.deleted !== true &&
        (opts.profileId === undefined || e.profileId === opts.profileId),
    );
    const sorted = [...visible].sort(
      (a, b) =>
        b.startedAt - a.startedAt ||
        (a.eventId < b.eventId ? 1 : a.eventId > b.eventId ? -1 : 0),
    );
    const filtered = page > 0 ? sorted.filter((e) => e.startedAt < page) : sorted;
    const slice = filtered.slice(0, limit);
    const hasMore = filtered.length > slice.length;
    return {
      events: slice.map((e) => ({ ...e })),
      nextCursor:
        hasMore && slice.length > 0
          ? slice[slice.length - 1]!.startedAt
          : null,
    };
  }

  // ---------- task 2.5: profile-scoped watchlist selection ----------

  /**
   * ADR-039 watchlist write: atomically stores the row and queues its op.
   *
   * - Add (no row): missing `status`/`updatedAt` default to 'added'/
   *   `addedAt`; missing `addedAt` defaults to the store clock.
   * - Update (live row): omitted fields keep the stored values; legacy rows
   *   without `status`/`updatedAt` are read as 'added'/`addedAt`.
   * - Revive (tombstone row, `opts.revive === true`): the row becomes live,
   *   `status` ALWAYS resets to 'added', and `updatedAt` comes from the input
   *   or falls back to `addedAt` (ADR-039 1.4). Without `revive` an update of
   *   a tombstone rejects INVALID_INPUT.
   */
  async putWatchlist(
    input: WatchlistWriteInput,
    opts: { opId?: string; revive?: boolean } = {},
  ): Promise<void> {
    if (typeof input?.profileId !== 'string' || input.profileId.trim() === '') {
      throw new UserDataError('INVALID_INPUT', 'watchlist item requires a profileId');
    }
    if (input.profileId === FAMILY_PROFILE_ID) {
      throw new UserDataError(
        'PROFILE_FAMILY_READONLY',
        'the family screen is virtual and never stores watchlist items',
      );
    }
    if (input.mediaType !== 'movie' && input.mediaType !== 'tv') {
      throw new UserDataError('INVALID_INPUT', "watchlist mediaType must be 'movie' or 'tv'");
    }
    if (!Number.isSafeInteger(input.tmdbId) || input.tmdbId <= 0) {
      throw new UserDataError('INVALID_INPUT', 'watchlist tmdbId must be a positive integer');
    }
    if (input.status !== undefined && !isWatchlistStatus(input.status)) {
      throw new UserDataError('INVALID_INPUT', 'invalid watchlist status');
    }
    if (input.addedAt !== undefined && !isValidWatchlistTimestamp(input.addedAt)) {
      throw new UserDataError('INVALID_INPUT', 'invalid watchlist addedAt');
    }
    if (input.updatedAt !== undefined && !isValidWatchlistTimestamp(input.updatedAt)) {
      throw new UserDataError('INVALID_INPUT', 'invalid watchlist updatedAt');
    }
    const storage = this.#storageDatabase();
    const tombstoneWithoutRevive = await storage.transaction(
      ['watchlist', 'outbox', 'meta'],
      'readwrite',
      async (tx) => {
        const existing = await tx.get<StoredWatchlistRow>('watchlist', [
          input.profileId,
          input.mediaType,
          input.tmdbId,
        ]);
        if (existing?.deleted === true && opts.revive !== true) {
          return true;
        }
        const now = this.#now();
        const revived = existing?.deleted === true;
        let row: WatchlistItem;
        if (existing === undefined || revived) {
          const addedAt = input.addedAt ?? now;
          row = {
            profileId: input.profileId,
            mediaType: input.mediaType,
            tmdbId: input.tmdbId,
            addedAt,
            // ADR-039 1.4: revive always resets status to 'added'.
            status: revived ? 'added' : (input.status ?? 'added'),
            updatedAt: input.updatedAt ?? addedAt,
          };
        } else {
          const addedAt = input.addedAt ?? existing.addedAt;
          row = {
            profileId: input.profileId,
            mediaType: input.mediaType,
            tmdbId: input.tmdbId,
            addedAt,
            status:
              input.status ??
              (isWatchlistStatus(existing.status) ? existing.status : 'added'),
            updatedAt:
              input.updatedAt ??
              (isValidWatchlistTimestamp(existing.updatedAt)
                ? existing.updatedAt
                : existing.addedAt),
          };
        }
        const stored: StoredWatchlistRow = { ...row };
        if (!revived && typeof existing?.seq === 'number') {
          stored.seq = existing.seq;
        }
        await tx.put('watchlist', stored);
        const entityKey = JSON.stringify([
          row.profileId,
          row.mediaType,
          row.tmdbId,
        ]);
        const op: OutboxOp = {
          opId: opts.opId ?? this.#randomId(),
          entity: 'watchlist',
          entityKey,
          fields: { ...row },
          ...(revived ? { revive: true, intent: 'add' } : {}),
          ...(typeof existing?.seq === 'number'
            ? { baseSeq: existing.seq }
            : {}),
          createdAt: now,
        };
        // Coalesce consecutive edits to a confirmed live row before sync: a
        // second op with the same baseSeq would conflict with this device's
        // own first write and overwrite the latest value with the first one.
        const pending = (await tx.getAll<OutboxOp>('outbox'))
          .filter(
            (o) =>
              o.entity === 'watchlist' &&
              o.entityKey === entityKey &&
              o.hold === undefined &&
              o.userSaved !== true,
          )
          .sort((a, b) => (a.queueOrder ?? 0) - (b.queueOrder ?? 0))
          .pop();
        if (
          pending !== undefined &&
          pending.inFlight !== true &&
          pending.revive !== true &&
          !revived &&
          (typeof existing?.seq === 'number' || pending.baseSeq !== undefined)
        ) {
          await tx.put('outbox', {
            ...pending,
            fields: { ...row },
            ...(pending.baseSeq === undefined &&
            typeof existing?.seq === 'number'
              ? { baseSeq: existing.seq }
              : {}),
          });
          return false;
        }
        await stampQueueOrders(tx, [op]);
        return false;
      },
    );
    if (tombstoneWithoutRevive) {
      throw new UserDataError(
        'INVALID_INPUT',
        'watchlist item is deleted; pass revive: true to re-add it',
      );
    }
  }

  /**
   * Watchlist items of one profile, newest first. Tombstoned rows (deleted
   * profile) are excluded. Minimal per-profile query; family aggregation
   * (familyWatchlist) builds on it in task 2.8.
   */
  async listWatchlist(profileId: string): Promise<WatchlistItem[]> {
    const storage = this.#storageDatabase();
    const rows = await storage.transaction('watchlist', 'readonly', (tx) =>
      tx.getAllByIndex<WatchlistItem>('watchlist', 'byProfile', profileId),
    );
    return rows
      .filter((w) => w.deleted !== true)
      .map((w) => {
        const item: StoredWatchlistRow = { ...w };
        delete item.seq; // sync metadata stays internal
        // ADR-039 1.5: pre-migration local rows default to status='added'
        // and updatedAt=addedAt.
        item.status = item.status ?? 'added';
        item.updatedAt = item.updatedAt ?? item.addedAt;
        return item;
      })
      .sort((a, b) => b.addedAt - a.addedAt);
  }

  // ---------- task 2.4: export/import ----------

  /** Exports every syncable store (device-local stores excluded). */
  async exportAll(): Promise<ExportBundle> {
    return exportAllFn(this);
  }

  /**
   * Imports a bundle additively into the syncable stores. Duplicate keys
   * merge (last writer wins - bundles are full snapshots, and a duplicate
   * infohash must not create two torrent records). Unknown stores or newer
   * bundle versions are rejected BEFORE any write; quota failures surface as
   * QUOTA_EXCEEDED with nothing half-written (single transaction).
   */
  async importAll(bundle: ExportBundle): Promise<void> {
    await importAllFn(this, bundle);
  }
}

/** Latest episode wins for series; ties fall back to updatedAt. */
function isLaterEpisode(candidate: Progress, current: Progress): boolean {
  if (candidate.season !== current.season) {
    return candidate.season > current.season;
  }
  if (candidate.episode !== current.episode) {
    return candidate.episode > current.episode;
  }
  return candidate.updatedAt > current.updatedAt;
}
