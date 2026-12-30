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

const CURSOR_META_KEY = 'syncCursor';
/**
 * Last wipe_generation observed by this device (ADR-029): server state stored
 * device-local next to the cursor; the client sends it with every push/pull
 * and the server rejects a mismatch with FULL_RESYNC_REQUIRED. Missing == 0
 * (backward-compat convention: pre-generation accounts carry generation 0).
 */
const GENERATION_META_KEY = 'syncGeneration';
const SYNC_STATE_META_KEY = 'syncState';
export const REJECTED_LOG_META_KEY = 'rejectedLog';
/**
 * Device UUID (v7) record key in `meta` (ADR-030 D3.1): device-local, never
 * synced or exported (`meta` is in DEVICE_LOCAL_STORES); the same UUID means
 * the same logical device (ADR-030 D3.4).
 */
const DEVICE_ID_META_KEY = 'deviceId';
/**
 * Id of the device DEFAULT profile (ADR-030 D2.3): device-local meta, never
 * synced or exported; stamped idempotently by ensureFirstProfile (self-heal
 * for installations created before the key existed).
 */
export const DEFAULT_PROFILE_META_KEY = 'defaultProfileId';
/**
 * Pending default-profile reconciliation (ADR-030 D2.3/D6.2a): device-local
 * meta, never synced; set when the default profile's creation op is rejected
 * PROFILE_NAME_TAKEN, consumed by resolveReconciliation (Tasks 6-7).
 */
export const PENDING_RECONCILIATION_META_KEY = 'pendingReconciliation';
/**
 * Profile ids whose deletion (tombstone) or wipe marker (progressHistoryWiped)
 * this device OBSERVED via pull/bootstrap (spec rule 16: «если удаление
 * обнаружено ... op'и, созданные до удаления, автоматически не штампуются»).
 * Persistent: the knowledge outlives the tombstone row once a recovery
 * replaces it. Epoch-less progress/history ops of these profiles stay held
 * for the explicit keep/discard choice instead of being auto-stamped with a
 * restored epoch (CodeRabbit Major, PR #41).
 */
const RECOVERY_OBSERVED_META_KEY = 'recoveryObservedProfiles';

/**
 * Rule-16 pending tombstone cleanup candidates (CodeRabbit Minor+Major, PR #41
 * rounds 7-9): per-profile identities {boundary, tombstoneSeq} (the boundary is
 * the queue counter at the start of the pull run that FIRST delivered each
 * profile's tombstone). Persisted atomically with each page cursor, so a
 * transport failure between pages cannot lose the candidates; a retry resumes
 * with the persisted boundaries and assigns newly observed profiles its own
 * start counter. A completing run acknowledges ONLY the candidate identities
 * it processed (boundary + tombstone seq must BOTH match, verified in the
 * transaction before any op deletion) - candidates committed by another
 * overlapping run survive, keeping their cleanup retryable.
 */
const PENDING_TOMBSTONE_CLEANUP_META_KEY = 'pendingTombstoneCleanup';

/**
 * Identity of ONE rule-16 cleanup candidate (CodeRabbit follow-up, PR #41
 * round 9): the boundary alone is NOT unique - two tombstones for the same
 * profile can share a boundary when no op was enqueued between them (a
 * revival + re-tombstone during an overlapping pull). `tombstoneSeq` (the
 * tombstone revision's server seq) distinguishes them: a run acknowledges only
 * the candidate whose identity it PROCESSED, verified in the transaction
 * BEFORE any op deletion.
 */
export interface TombstoneCandidateIdentity {
  /** Per-profile recovery boundary (plan: `recoveryBoundaries[profileId]`):
   * the queue counter at the START of the pull run that FIRST delivered this
   * profile's tombstone - the op cleanup cutoff (round 8 Major/Minor). */
  boundary: number;
  /** Server seq of the tombstone revision this candidate tracks. */
  tombstoneSeq: number;
}

/** A persisted rule-16 cleanup candidate (see PENDING_TOMBSTONE_CLEANUP_META_KEY). */
export interface PendingTombstoneCleanup {
  /**
   * Per-profile candidates (plan: `recoveryBoundaries[profileId]`):
   * profileId -> identity {boundary, tombstoneSeq}. A profile is a cleanup
   * candidate exactly while it has an entry here; the confirmed cleanup
   * removes only its ops queued at or below ITS OWN boundary.
   */
  candidates: Record<string, TombstoneCandidateIdentity>;
}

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

function parseCandidates(value: unknown): Record<string, TombstoneCandidateIdentity> {
  const out: Record<string, TombstoneCandidateIdentity> = {};
  if (typeof value !== 'object' || value === null) {
    return out;
  }
  for (const [profileId, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw !== 'object' || raw === null) {
      continue;
    }
    const c = raw as { boundary?: unknown; tombstoneSeq?: unknown };
    if (
      typeof c.boundary === 'number' &&
      Number.isFinite(c.boundary) &&
      typeof c.tombstoneSeq === 'number' &&
      Number.isFinite(c.tombstoneSeq)
    ) {
      out[profileId] = { boundary: c.boundary, tombstoneSeq: c.tombstoneSeq };
    }
  }
  return out;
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

/**
 * Records observed deletions/wipes inside the caller's transaction (the
 * transaction MUST include the 'meta' store). Pull/bootstrap call this in
 * the same atomic apply that writes the tombstone/wipe-marker row.
 */
export function markProfilesRecoveryObservedInTx(
  tx: IDBTransaction,
  profileIds: readonly string[],
): void {
  if (profileIds.length === 0) {
    return;
  }
  const meta = tx.objectStore('meta');
  const request = meta.get(RECOVERY_OBSERVED_META_KEY);
  request.onsuccess = () => {
    const row = request.result as { key: string; value?: unknown } | undefined;
    const existing = Array.isArray(row?.value)
      ? (row.value as unknown[]).filter((p): p is string => typeof p === 'string')
      : [];
    const merged = [...new Set([...existing, ...profileIds])];
    meta.put({ key: RECOVERY_OBSERVED_META_KEY, value: merged });
  };
}

/**
 * Merges the rule-16 pending tombstone cleanup candidates inside the caller's
 * transaction (the transaction MUST include the 'meta' store): adds `add`
 * (profileId + tombstone seq) with `boundary` as their recovery boundary,
 * removes `remove` (revivals cancel a candidate). For an EXISTING candidate:
 * the SAME tombstone seq keeps the stored boundary (first wins - the boundary
 * is fixed by the pull that FIRST delivered the tombstone, and an overlapping
 * run must not widen it - CodeRabbit Major, PR #41 round 8); a DIFFERENT seq
 * is a NEW tombstone (revive -> re-tombstone) and replaces the identity.
 * An empty candidate set deletes the persisted row. Used by applyPullPage so
 * the candidates commit atomically with the page cursor (CodeRabbit Minor,
 * PR #41).
 */
export function mergePendingTombstoneCleanupInTx(
  tx: IDBTransaction,
  add: ReadonlyArray<{ profileId: string; tombstoneSeq: number }>,
  remove: readonly string[],
  boundary: number | undefined,
): void {
  const meta = tx.objectStore('meta');
  const request = meta.get(PENDING_TOMBSTONE_CLEANUP_META_KEY);
  request.onsuccess = () => {
    const row = request.result as { key: string; value?: unknown } | undefined;
    const existing = parseCandidates(
      (row?.value as PendingTombstoneCleanup | undefined)?.candidates,
    );
    for (const profileId of remove) {
      delete existing[profileId];
    }
    for (const { profileId, tombstoneSeq } of add) {
      const current = existing[profileId];
      if (current !== undefined && current.tombstoneSeq === tombstoneSeq) {
        continue; // same tombstone re-delivered: keep the first boundary
      }
      existing[profileId] = { boundary: boundary ?? 0, tombstoneSeq };
    }
    if (Object.keys(existing).length === 0) {
      if (row !== undefined) {
        meta.delete(PENDING_TOMBSTONE_CLEANUP_META_KEY);
      }
      return;
    }
    meta.put({ key: PENDING_TOMBSTONE_CLEANUP_META_KEY, value: { candidates: existing } });
  };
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

function normalizeSyncState(
  record: { key: string; value: unknown } | undefined,
): SyncState {
  const value = record?.value;
  if (typeof value === 'object' && value !== null) {
    const v = value as {
      queueCounter?: unknown;
      recoveryBoundaries?: unknown;
      appliedWipeEpochs?: unknown;
    };
    const appliedWipeEpochs: Record<string, string> = {};
    if (typeof v.appliedWipeEpochs === 'object' && v.appliedWipeEpochs !== null) {
      for (const [profileId, epoch] of Object.entries(
        v.appliedWipeEpochs as Record<string, unknown>,
      )) {
        if (typeof epoch === 'string' && epoch !== '') {
          appliedWipeEpochs[profileId] = epoch;
        }
      }
    }
    return {
      queueCounter: typeof v.queueCounter === 'number' ? v.queueCounter : 0,
      recoveryBoundaries: Array.isArray(v.recoveryBoundaries)
        ? v.recoveryBoundaries.filter((n): n is number => typeof n === 'number')
        : [],
      appliedWipeEpochs,
    };
  }
  return { queueCounter: 0, recoveryBoundaries: [], appliedWipeEpochs: {} };
}

/**
 * Reads the device sync state INSIDE the caller's transaction and hands it to
 * `onValue` from the request callback (chain further requests from that
 * callback to keep the transaction alive). Used by the pull page apply to
 * gate the wipe-marker epochs without leaving the transaction
 * (CodeRabbit Major, PR #41 round 8).
 */
export function readSyncStateInTx(tx: IDBTransaction, onValue: (state: SyncState) => void): void {
  const request = tx.objectStore('meta').get(SYNC_STATE_META_KEY);
  request.onsuccess = () => {
    onValue(normalizeSyncState(request.result as { key: string; value: unknown } | undefined));
  };
}

/**
 * Records the applied wipe-marker epochs for ALL profiles of one page in a
 * SINGLE read-modify-write inside the caller's transaction (the transaction
 * MUST include the 'meta' store): each wipe epoch applies exactly once even if
 * the server re-delivers the marker (CodeRabbit Major, PR #41 round 8; plan:
 * `appliedWipeEpochs`). Per-profile calls would race (CodeRabbit Minor, PR #41
 * round 9): every call's read is queued before any callback writes, so with
 * two markers both reads see the pre-write state and the LAST put drops the
 * earlier profile's epoch - a re-delivered marker would then re-apply its
 * wipe. One read -> apply every entry -> one write. `queueCounter` and
 * `recoveryBoundaries` are preserved (normalizeSyncState).
 */
export function recordAppliedWipeEpochsInTx(
  tx: IDBTransaction,
  entries: ReadonlyArray<{ profileId: string; epoch: string }>,
): void {
  if (entries.length === 0) {
    return;
  }
  const meta = tx.objectStore('meta');
  const request = meta.get(SYNC_STATE_META_KEY);
  request.onsuccess = () => {
    const state = normalizeSyncState(request.result as { key: string; value: unknown } | undefined);
    for (const { profileId, epoch } of entries) {
      state.appliedWipeEpochs[profileId] = epoch;
    }
    meta.put({ key: SYNC_STATE_META_KEY, value: state });
  };
}

/**
 * Identity-verified acknowledgement of ONE persisted rule-16 cleanup candidate
 * (CodeRabbit Minor + follow-up, PR #41 round 9): removes the candidate ONLY
 * when its stored identity (boundary AND tombstone seq) still equals the one
 * this run processed - a NEWER candidate for the same profile (committed by
 * another overlapping run after this run read it) survives, so an interrupted
 * cleanup stays retryable. The row is deleted when no candidate remains.
 * Chain-safe inside any transaction that includes the 'meta' store.
 */
function acknowledgeCandidateInTx(
  tx: IDBTransaction,
  profileId: string,
  identity: TombstoneCandidateIdentity,
): void {
  const meta = tx.objectStore('meta');
  const request = meta.get(PENDING_TOMBSTONE_CLEANUP_META_KEY);
  request.onsuccess = () => {
    const row = request.result as { key: string; value?: unknown } | undefined;
    if (row === undefined) {
      return;
    }
    const candidates = parseCandidates(
      (row.value as PendingTombstoneCleanup | undefined)?.candidates,
    );
    const current = candidates[profileId];
    if (
      current === undefined ||
      current.boundary !== identity.boundary ||
      current.tombstoneSeq !== identity.tombstoneSeq
    ) {
      return; // a newer candidate owns this profile now: leave it untouched
    }
    delete candidates[profileId];
    if (Object.keys(candidates).length === 0) {
      meta.delete(PENDING_TOMBSTONE_CLEANUP_META_KEY);
      return;
    }
    meta.put({ key: PENDING_TOMBSTONE_CLEANUP_META_KEY, value: { candidates } });
  };
}

/**
 * Stamps op.queueOrder from the persistent monotonic counter and puts the op
 * into the outbox. The meta read/write happens inside the caller's
 * transaction, so counter values are never skipped or reused, and the order
 * survives app restarts (spec: counter, not clocks). Every op-writing path
 * (store + profile/torrent/mediaLink modules) MUST use this so the replay
 * order is total and monotonic (task 3.1).
 */
export function putOpWithQueueOrder(tx: IDBTransaction, op: OutboxOp): void {
  stampQueueOrders(tx, [op]);
}

/**
 * Batch variant for transactions that queue several ops at once (e.g.
 * torrent upsert queues a torrent op plus an optional media-link op): the
 * counter is read once and every op receives the next value in array order.
 */
export function stampQueueOrders(
  tx: IDBTransaction,
  ops: readonly OutboxOp[],
): void {
  if (ops.length === 0) {
    return;
  }
  const meta = tx.objectStore('meta');
  const outbox = tx.objectStore('outbox');
  const request = meta.get(SYNC_STATE_META_KEY);
  request.onsuccess = () => {
    const state = normalizeSyncState(
      request.result as { key: string; value: unknown } | undefined,
    );
    for (const op of ops) {
      state.queueCounter += 1;
      op.queueOrder = state.queueCounter;
      outbox.put(op);
    }
    meta.put({ key: SYNC_STATE_META_KEY, value: state });
  };
}

/**
 * Writes the sync cursor inside the caller's transaction (the transaction
 * MUST include the 'meta' store). Used by the pull/bootstrap application,
 * which advances the cursor atomically together with the data it applies
 * (spec: pull/bootstrap responses move the cursor; push cursors do not).
 */
export function setCursorInTx(tx: IDBTransaction, seq: number): void {
  tx.objectStore('meta').put({ key: CURSOR_META_KEY, value: seq });
}

/**
 * Reads the sync cursor INSIDE the caller's transaction and hands it to
 * `onValue` from the request callback (chain further requests from that
 * callback to keep the transaction alive; an errored read propagates to the
 * transaction and aborts it loudly). Used to compare a bootstrap snapshot's
 * cursor against the committed cursor atomically with the replacement, so a
 * stale snapshot can be rejected instead of pairing old rows with a newer
 * cursor (CodeRabbit Major, PR #41).
 */
export function readCursorInTx(
  tx: IDBTransaction,
  onValue: (cursor: number) => void,
): void {
  const request = tx.objectStore('meta').get(CURSOR_META_KEY);
  request.onsuccess = () => {
    const row = request.result as { key: string; value?: unknown } | undefined;
    onValue(typeof row?.value === 'number' ? row.value : 0);
  };
}

/**
 * Writes the wipe generation inside the caller's transaction (the transaction
 * MUST include the 'meta' store). Used by the bootstrap application, which
 * commits the generation atomically with the snapshot and cursor it applies
 * (ADR-029): an interrupted apply must never leave the generation of an
 * unapplied snapshot behind.
 */
export function setGenerationInTx(tx: IDBTransaction, generation: number): void {
  tx.objectStore('meta').put({ key: GENERATION_META_KEY, value: generation });
}

/**
 * Reads the wipe generation INSIDE the caller's transaction and hands it to
 * `onValue` from the request callback (chain further requests from that
 * callback to keep the transaction alive). Used to compare a bootstrap
 * response's generation against the stored one atomically with the
 * replacement, so a wipe snapshot (a DIFFERENT generation, possibly a lower
 * cursor) is applied instead of being rejected by the stale-cursor guard
 * (ADR-029; CodeRabbit Major, PR #47).
 */
export function readGenerationInTx(
  tx: IDBTransaction,
  onValue: (generation: number) => void,
): void {
  const request = tx.objectStore('meta').get(GENERATION_META_KEY);
  request.onsuccess = () => {
    const row = request.result as { key: string; value?: unknown } | undefined;
    onValue(typeof row?.value === 'number' ? row.value : 0);
  };
}

/**
 * Records a recovery boundary inside the caller's transaction (the
 * transaction MUST include the 'meta' store). Bootstrap uses this so the
 * boundary, the replaced snapshot and the cursor commit together.
 */
export function recordRecoveryBoundaryInTx(tx: IDBTransaction): void {
  const meta = tx.objectStore('meta');
  const request = meta.get(SYNC_STATE_META_KEY);
  request.onsuccess = () => {
    const state = normalizeSyncState(
      request.result as { key: string; value: unknown } | undefined,
    );
    state.recoveryBoundaries = [...state.recoveryBoundaries, state.queueCounter + 1];
    meta.put({ key: SYNC_STATE_META_KEY, value: state });
  };
}

/** Continue-watching threshold: strictly more than 2% watched (plan 2.3). */
export const CONTINUE_MIN_POSITION_RATIO = 0.02;

/** History retention cap; oldest events are trimmed first (plan 2.3). */
export const DEFAULT_HISTORY_MAX_EVENTS = 5000;

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
    tx.onerror = () => reject(tx.error ?? new Error('transaction error'));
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
  factory: IDBFactory;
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
  readonly #factory: IDBFactory;
  readonly #now: () => number;
  readonly #randomId: () => string;
  readonly #uuidProvider: () => string;
  readonly #historyMaxEvents: number;
  #database?: UserDataDatabase;

  constructor(opts: UserDataStoreOptions) {
    if (opts?.factory === null || opts?.factory === undefined) {
      throw new UserDataError('INVALID_INPUT', 'an IDBFactory is required');
    }
    this.#factory = opts.factory;
    this.#database = opts.database;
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
    const db = this.database;
    return new Promise((resolve, reject) => {
      // get + conditional put in ONE transaction: a concurrent ensureDeviceId()
      // can never mint a second UUID for the same store (IDB serializes).
      const tx = db.db.transaction('meta', 'readwrite');
      const meta = tx.objectStore('meta');
      const req = meta.get(DEVICE_ID_META_KEY);
      req.onsuccess = () => {
        try {
          const existing = (req.result as { value?: unknown } | undefined)?.value;
          if (typeof existing === 'string') {
            done(tx).then(() => resolve(existing), reject);
            return;
          }
          const id = this.nextEntityId();
          meta.put({ key: DEVICE_ID_META_KEY, value: id });
          done(tx).then(() => resolve(id), reject);
        } catch (e) {
          // Fail-closed (ADR-030 D4.1/F3): reject instead of leaving the
          // promise pending; the transaction commits with no write.
          reject(e);
        }
      };
      req.onerror = () => reject(req.error);
    });
  }

  /** Opens (or re-opens for the same account) the per-account database. */
  async init(accountId: string): Promise<void> {
    if (this.#database !== undefined) {
      if (this.#database.accountId === accountId) {
        return; // idempotent
      }
      this.close();
    }
    this.#database = await openUserDataDatabase({
      factory: this.#factory,
      accountId,
    });
  }

  get database(): UserDataDatabase {
    if (this.#database === undefined) {
      throw new UserDataError(
        'INVALID_INPUT',
        'store is not initialized; call init(accountId) first',
      );
    }
    return this.#database;
  }

  close(): void {
    this.#database?.close();
    this.#database = undefined;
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
    const db = this.database;
    if (value.profileId === FAMILY_PROFILE_ID) {
      throw new UserDataError(
        'PROFILE_FAMILY_READONLY',
        'the family screen is virtual and never stores progress',
      );
    }
    const tx = db.db.transaction(['progress', 'outbox', 'meta', 'profiles'], 'readwrite');
    try {
      // The profile read runs inside the write transaction; the row + op are
      // put from its success callback so no await gap can auto-commit the tx.
      const profileRequest = tx.objectStore('profiles').get(value.profileId);
      profileRequest.onsuccess = () => {
        const epoch =
          value.dataEpoch ?? knownProfileEpoch(profileRequest.result as Profile | undefined);
        // ADR-039 7.4: an ordinary progress write revives a tombstone by LWW.
        const live: Progress = { ...value };
        delete live.deleted;
        const stamped: Progress = epoch !== undefined ? { ...live, dataEpoch: epoch } : live;
        tx.objectStore('progress').put(stamped);
        const op: OutboxOp = {
          opId: opts.opId ?? this.#randomId(),
          entity: 'progress',
          entityKey: progressKey(stamped),
          fields: { ...stamped },
          ...(epoch !== undefined ? { profileDataEpoch: epoch } : {}),
          createdAt: this.#now(),
        };
        putOpWithQueueOrder(tx, op);
      };
      profileRequest.onerror = () => {
        tx.abort();
      };
    } catch (err) {
      // A request failed synchronously (e.g. invalid composite key): the
      // transaction aborts; drain it so the rejection surfaces cleanly.
      await done(tx).catch(() => undefined);
      throw new UserDataError('INVALID_INPUT', 'failed to write progress', {
        cause: err,
      });
    }
    await done(tx);
  }

  /** Queues an arbitrary op (opId/createdAt filled in when omitted). */
  async enqueue(input: OutboxOpInput): Promise<void> {
    const db = this.database;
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
    const tx = db.db.transaction(['outbox', 'meta'], 'readwrite');
    putOpWithQueueOrder(tx, op);
    await done(tx);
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
    const db = this.database;
    const tx = db.db.transaction(['outbox', 'meta'], 'readonly');
    const opsRequest = tx.objectStore('outbox').index('createdAt').getAll(null, limit);
    const cursorRequest = tx.objectStore('meta').get(CURSOR_META_KEY);
    const generationRequest = tx.objectStore('meta').get(GENERATION_META_KEY);
    const snapshot = await new Promise<PushSnapshot>((resolve, reject) => {
      let ops: OutboxOp[] | undefined;
      let cursor: number | undefined;
      let generation: number | undefined;
      const settle = (): void => {
        if (ops !== undefined && cursor !== undefined && generation !== undefined) {
          resolve({ ops, cursor, generation });
        }
      };
      opsRequest.onsuccess = () => {
        ops = opsRequest.result as OutboxOp[];
        settle();
      };
      cursorRequest.onsuccess = () => {
        const row = cursorRequest.result as { key: string; value?: unknown } | undefined;
        cursor = typeof row?.value === 'number' ? row.value : 0;
        settle();
      };
      generationRequest.onsuccess = () => {
        const row = generationRequest.result as { key: string; value?: unknown } | undefined;
        generation = typeof row?.value === 'number' ? row.value : 0;
        settle();
      };
      opsRequest.onerror = () => reject(opsRequest.error);
      cursorRequest.onerror = () => reject(cursorRequest.error);
      generationRequest.onerror = () => reject(generationRequest.error);
    });
    await done(tx);
    return snapshot;
  }

  /** Pending ops in creation order, at most `limit`. */
  async pendingOps(limit: number): Promise<OutboxOp[]> {
    const db = this.database;
    const tx = db.db.transaction('outbox', 'readonly');
    const request = tx.objectStore('outbox').index('createdAt').getAll(null, limit);
    const ops = await new Promise<OutboxOp[]>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result as OutboxOp[]);
      request.onerror = () => reject(request.error);
    });
    await done(tx);
    return ops;
  }

  /**
   * All outbox op ids currently queued (CodeRabbit Major, PR #55): the push
   * queue re-checks its snapshot against this right before the wire - a
   * concurrent reconciliation can REWRITE (fresh identity) or DROP an op
   * between the snapshot and the send, and a stale snapshot must never go
   * out under the old key. One bounded read-only scan.
   */
  async listOpIds(): Promise<Set<string>> {
    const db = this.database;
    const tx = db.db.transaction('outbox', 'readonly');
    const request = tx.objectStore('outbox').getAllKeys();
    const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result as IDBValidKey[]);
      request.onerror = () => reject(request.error);
    });
    await done(tx);
    return new Set(keys.map((key) => String(key)));
  }

  /**
   * Number of ops currently queued in the outbox, INCLUDING durable holds
   * (a held op is undelivered): the logout backup decision must see
   * "remaining work" instead of an empty queue while holds are unresolved.
   * Same outbox access as listOpIds, allocation-free count.
   */
  async countOutbox(): Promise<number> {
    const db = this.database;
    const tx = db.db.transaction('outbox', 'readonly');
    const request = tx.objectStore('outbox').count();
    const count = await new Promise<number>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await done(tx);
    return count;
  }

  /**
   * Deletes exactly the acknowledged ops. The sync engine calls this only
   * after the server accepted them; anything else stays for retry.
   */
  async ackOps(opIds: readonly string[]): Promise<void> {
    const db = this.database;
    const tx = db.db.transaction('outbox', 'readwrite');
    const store = tx.objectStore('outbox');
    for (const opId of opIds) {
      store.delete(opId);
    }
    await done(tx);
  }

  // ---------- task 3.1: sync state and outbox op metadata ----------

  /** Device sync state (queue counter + recovery boundaries; persistent). */
  async getSyncState(): Promise<SyncState> {
    const db = this.database;
    const tx = db.db.transaction('meta', 'readonly');
    const request = tx.objectStore('meta').get(SYNC_STATE_META_KEY);
    const record = await new Promise<{ key: string; value: unknown } | undefined>(
      (resolve, reject) => {
        request.onsuccess = () => resolve(request.result as { key: string; value: unknown } | undefined);
        request.onerror = () => reject(request.error);
      },
    );
    await done(tx);
    return normalizeSyncState(record);
  }

  /** Marks sent ops in-flight so local writes never mutate a snapshot on the wire. */
  async setOpsInFlight(opIds: readonly string[], inFlight: boolean): Promise<void> {
    const db = this.database;
    const tx = db.db.transaction('outbox', 'readwrite');
    const store = tx.objectStore('outbox');
    for (const opId of opIds) {
      const request = store.get(opId);
      request.onsuccess = () => {
        const op = request.result as OutboxOp | undefined;
        if (op === undefined) {
          return;
        }
        if (inFlight) {
          op.inFlight = true;
        } else {
          delete op.inFlight;
        }
        store.put(op);
      };
    }
    await done(tx);
  }

  /** Rebinds pending watchlist edits of one item to the seq an earlier op got. */
  async rebasePendingWatchlist(
    entityKey: string,
    fromBaseSeq: number | undefined,
    nextSeq: number,
  ): Promise<void> {
    const db = this.database;
    const tx = db.db.transaction('outbox', 'readwrite');
    const store = tx.objectStore('outbox');
    const request = store.getAll();
    request.onsuccess = () => {
      for (const op of request.result as OutboxOp[]) {
        if (
          op.entity === 'watchlist' &&
          op.entityKey === entityKey &&
          op.inFlight !== true &&
          op.baseSeq === fromBaseSeq
        ) {
          op.baseSeq = nextSeq;
          store.put(op);
        }
      }
    };
    await done(tx);
  }

  /**
   * Records a recovery boundary at the recovery pull/bootstrap (spec rule
   * 16): the boundary is the NEXT queue position, so ops with queueOrder
   * below it were written BEFORE the recovery (pre-recovery offline edits)
   * and ops at/after it were written after. The boundary is a persistent
   * counter value, not a clock, and survives app restarts.
   */
  async recordRecoveryBoundary(): Promise<void> {
    const db = this.database;
    const tx = db.db.transaction('meta', 'readwrite');
    recordRecoveryBoundaryInTx(tx);
    await done(tx);
  }

  /**
   * Merges a device-local metadata patch into an outbox op. An explicit
   * `undefined` value clears the field (e.g. releasing a hold). A missing
   * op is a no-op (it may already have been acked).
   */
  async updateOutboxOp(opId: string, patch: OutboxOpPatch): Promise<void> {
    const db = this.database;
    const tx = db.db.transaction('outbox', 'readwrite');
    const store = tx.objectStore('outbox');
    const request = store.get(opId);
    request.onsuccess = () => {
      const op = request.result as OutboxOp | undefined;
      if (op === undefined) {
        return;
      }
      const target = op as unknown as Record<string, unknown>;
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) {
          delete target[key];
        } else {
          target[key] = value;
        }
      }
      store.put(op);
    };
    await done(tx);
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
   * and the next push round sends the held ops. Sweeps the WHOLE outbox via
   * a readwrite IDB cursor - no paging window, so no op is left held behind
   * the sweep (Greptile PR #73). Other hold kinds (consent) and missing ops
   * are untouched no-ops. Returns the number of holds cleared. Idempotent.
   */
  async releaseDeviceHolds(): Promise<number> {
    const db = this.database;
    const tx = db.db.transaction('outbox', 'readwrite');
    const store = tx.objectStore('outbox');
    let released = 0;
    const request = store.openCursor();
    await new Promise<void>((resolve, reject) => {
      // The transaction can abort AFTER a successful cursor callback (e.g. a
      // quota failure on cursor.update): that request already succeeded and
      // gets no error event, so without abort handling the promise would
      // never settle and startup would hang (CodeRabbit PR #73).
      let settled = false;
      const settle = (err: unknown): void => {
        if (settled) {
          return;
        }
        settled = true;
        if (err === undefined) {
          resolve();
        } else {
          reject(err instanceof Error ? err : new Error('outbox sweep failed'));
        }
      };
      tx.onabort = () => settle(tx.error ?? new Error('outbox sweep aborted'));
      request.onsuccess = () => {
        try {
          const cursor = request.result;
          if (cursor === null) {
            settle(undefined);
            return;
          }
          const op = cursor.value as OutboxOp;
          if (op.hold === 'deviceUnknown') {
            // Same clear semantics as updateOutboxOp: delete the key.
            const target = op as unknown as Record<string, unknown>;
            delete target.hold;
            cursor.update(op);
            released += 1;
          }
          cursor.continue();
        } catch (err) {
          settle(err);
        }
      };
      request.onerror = () => settle(request.error);
    });
    await done(tx);
    return released;
  }

  // ---------- ADR-030 D2.3: default profile + pending reconciliation (meta, device-local) ----------

  /** Id of the device default profile (meta `defaultProfileId`; never synced). */
  async getDefaultProfileId(): Promise<string | undefined> {
    const db = this.database;
    const tx = db.db.transaction('meta', 'readonly');
    const request = tx.objectStore('meta').get(DEFAULT_PROFILE_META_KEY);
    const record = await new Promise<{ key: string; value: unknown } | undefined>(
      (resolve, reject) => {
        request.onsuccess = () =>
          resolve(request.result as { key: string; value: unknown } | undefined);
        request.onerror = () => reject(request.error);
      },
    );
    await done(tx);
    const value = record?.value;
    return typeof value === 'string' ? value : undefined;
  }

  /** Stamps the device default profile id (idempotent; ADR-030 D2.3). */
  async setDefaultProfileId(profileId: string): Promise<void> {
    const db = this.database;
    const tx = db.db.transaction('meta', 'readwrite');
    tx.objectStore('meta').put({ key: DEFAULT_PROFILE_META_KEY, value: profileId });
    await done(tx);
  }

  /** Pending default-profile reconciliation, or undefined when none (meta, device-local). */
  async getPendingReconciliation(): Promise<PendingReconciliation | undefined> {
    const db = this.database;
    const tx = db.db.transaction('meta', 'readonly');
    const request = tx.objectStore('meta').get(PENDING_RECONCILIATION_META_KEY);
    const record = await new Promise<{ key: string; value: unknown } | undefined>(
      (resolve, reject) => {
        request.onsuccess = () =>
          resolve(request.result as { key: string; value: unknown } | undefined);
        request.onerror = () => reject(request.error);
      },
    );
    await done(tx);
    const value = record?.value;
    return typeof value === 'object' && value !== null
      ? (value as PendingReconciliation)
      : undefined;
  }

  /** Records (or overwrites) the pending reconciliation for one op (D6.2a). */
  async setPendingReconciliation(pending: PendingReconciliation): Promise<void> {
    const db = this.database;
    const tx = db.db.transaction('meta', 'readwrite');
    tx.objectStore('meta').put({ key: PENDING_RECONCILIATION_META_KEY, value: pending });
    await done(tx);
  }

  /** Clears the pending reconciliation (consumed by resolveReconciliation). */
  async clearPendingReconciliation(): Promise<void> {
    const db = this.database;
    const tx = db.db.transaction('meta', 'readwrite');
    tx.objectStore('meta').delete(PENDING_RECONCILIATION_META_KEY);
    await done(tx);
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
    const db = this.database;
    const tx = db.db.transaction(['outbox', 'meta'], 'readwrite');
    const rows = tx.objectStore('outbox');
    let written = false;
    const request = rows.get(opId);
    request.onsuccess = () => {
      const op = request.result as OutboxOp | undefined;
      if (op === undefined) {
        return; // gone (acked concurrently): neither record is written
      }
      rows.put({ ...op, hold: 'reconciliation', lastError });
      tx.objectStore('meta').put({ key: PENDING_RECONCILIATION_META_KEY, value: pending });
      written = true;
    };
    request.onerror = () => tx.abort();
    await done(tx);
    return written;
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
    const db = this.database;
    const tx = db.db.transaction('outbox', 'readonly');
    const request = tx.objectStore('outbox').get(opId);
    const op = await new Promise<OutboxOp | undefined>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result as OutboxOp | undefined);
      request.onerror = () => reject(request.error);
    });
    await done(tx);
    return op;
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
    const key = idbKeyFor(op.entity, op.entityKey);
    const db = this.database;
    const tx = db.db.transaction(storeName, 'readwrite');
    const rows = tx.objectStore(storeName);
    const request = rows.get(key as IDBValidKey);
    request.onsuccess = () => {
      const row = request.result as Record<string, unknown> | undefined;
      if (row === undefined) {
        rows.put({ ...op.fields, dataEpoch: epoch }); // restore the kept value
        return;
      }
      const rowEpoch = row['dataEpoch'];
      if (typeof rowEpoch === 'string' && /^\d+$/.test(rowEpoch) && /^\d+$/.test(epoch)) {
        if (compareDecimalStrings(rowEpoch, epoch) >= 0) {
          return; // newer/equal generation: preserve the server version
        }
      } else if (typeof rowEpoch === 'string' && rowEpoch !== '' && rowEpoch !== epoch) {
        return; // opaque epoch: never overwrite on a guess
      }
      rows.put({ ...row, dataEpoch: epoch }); // older/epoch-less row: stamp E
    };
    request.onerror = () => tx.abort();
    await done(tx);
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
    const db = this.database;
    const tx = db.db.transaction('outbox', 'readwrite');
    const rows = tx.objectStore('outbox');
    let written = false;
    const request = rows.get(opId);
    request.onsuccess = () => {
      const op = request.result as OutboxOp | undefined;
      if (op === undefined || op.userSavedEpoch !== snapshotApprovalEpoch || op.hold === hold) {
        return; // gone / approval changed / already held: keep the newer decision
      }
      rows.put({ ...op, hold });
      written = true;
    };
    request.onerror = () => tx.abort();
    await done(tx);
    return written;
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
    const db = this.database;
    const tx = db.db.transaction('profiles', 'readonly');
    const request = tx.objectStore('profiles').get(profileId);
    const profile = await new Promise<Profile | undefined>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result as Profile | undefined);
      request.onerror = () => reject(request.error);
    });
    await done(tx);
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
    const db = this.database;
    const tx = db.db.transaction('profiles', 'readonly');
    const request = tx.objectStore('profiles').get(profileId);
    const profile = await new Promise<Profile | undefined>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result as Profile | undefined);
      request.onerror = () => reject(request.error);
    });
    await done(tx);
    return (
      profile !== undefined &&
      profile.deleted !== true &&
      typeof profile.dataEpoch !== 'string'
    );
  }

  /** Records a deletion/wipe observation for one profile (persistent meta). */
  async markProfileRecoveryObserved(profileId: string): Promise<void> {
    const db = this.database;
    const tx = db.db.transaction('meta', 'readwrite');
    markProfilesRecoveryObservedInTx(tx, [profileId]);
    await done(tx);
  }

  /** Profile ids whose deletion/wipe this device observed (persistent). */
  async listRecoveryObservedProfiles(): Promise<Set<string>> {
    const db = this.database;
    const tx = db.db.transaction('meta', 'readonly');
    const request = tx.objectStore('meta').get(RECOVERY_OBSERVED_META_KEY);
    const row = await new Promise<{ key: string; value?: unknown } | undefined>(
      (resolve, reject) => {
        request.onsuccess = () => resolve(request.result as { key: string; value?: unknown } | undefined);
        request.onerror = () => reject(request.error);
      },
    );
    await done(tx);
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
    const db = this.database;
    const tx = db.db.transaction(['meta', 'profiles'], 'readonly');
    const metaRequest = tx.objectStore('meta').get(RECOVERY_OBSERVED_META_KEY);
    const profileRequest = tx.objectStore('profiles').get(profileId);
    const [row, profile] = await Promise.all([
      new Promise<{ key: string; value?: unknown } | undefined>((resolve, reject) => {
        metaRequest.onsuccess = () => resolve(metaRequest.result as { key: string; value?: unknown } | undefined);
        metaRequest.onerror = () => reject(metaRequest.error);
      }),
      new Promise<Record<string, unknown> | undefined>((resolve, reject) => {
        profileRequest.onsuccess = () => resolve(profileRequest.result as Record<string, unknown> | undefined);
        profileRequest.onerror = () => reject(profileRequest.error);
      }),
    ]);
    await done(tx);
    if (this.#observedSet(row).has(profileId)) {
      return true;
    }
    return profile?.['progressHistoryWiped'] === true;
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
    const db = this.database;
    const tx = db.db.transaction('profiles', 'readonly');
    const request = tx.objectStore('profiles').get(profileId);
    const profile = await new Promise<Profile | undefined>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result as Profile | undefined);
      request.onerror = () => reject(request.error);
    });
    await done(tx);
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
    const db = this.database;
    const tx = db.db.transaction(['profiles', 'outbox', 'meta'], 'readwrite');
    const profileRequest = tx.objectStore('profiles').get(profileId);
    let removed = 0;
    profileRequest.onsuccess = () => {
      const profile = profileRequest.result as Profile | undefined;
      if (profile !== undefined && profile.deleted !== true) {
        return; // alive/revived: keep every op (explicit keep/discard choice)
      }
      const cleanOps = (): void => {
        const os = tx.objectStore('outbox');
        const request = os.getAll();
        request.onsuccess = () => {
          for (const op of request.result as OutboxOp[]) {
            if (
              (op.entity === 'progress' || op.entity === 'history') &&
              op.fields['profileId'] === profileId &&
              (op.queueOrder ?? Number.POSITIVE_INFINITY) <= maxQueueOrder
            ) {
              os.delete(op.opId);
              removed += 1;
            }
          }
          if (identity !== undefined) {
            acknowledgeCandidateInTx(tx, profileId, identity);
          }
        };
      };
      if (identity === undefined) {
        cleanOps();
        return;
      }
      // Identity verification FIRST (CodeRabbit follow-up, PR #41 round 9):
      // a stale run must not delete ops that a newer candidate still owns.
      const metaRequest = tx.objectStore('meta').get(PENDING_TOMBSTONE_CLEANUP_META_KEY);
      metaRequest.onsuccess = () => {
        const row = metaRequest.result as { key: string; value?: unknown } | undefined;
        const candidates = parseCandidates(
          (row?.value as PendingTombstoneCleanup | undefined)?.candidates,
        );
        const current = candidates[profileId];
        if (
          current === undefined ||
          current.boundary !== identity.boundary ||
          current.tombstoneSeq !== identity.tombstoneSeq
        ) {
          return; // a newer candidate owns this profile: nothing touched
        }
        cleanOps();
      };
    };
    await done(tx);
    return removed;
  }

  /**
   * Reads the persisted rule-16 pending tombstone cleanup candidates
   * (per-profile {boundary, tombstoneSeq} identities), or undefined when none
   * are pending. A pull retry resumes with the persisted boundaries so a
   * transport failure between pages cannot lose them (CodeRabbit Minor, PR #41).
   */
  async getPendingTombstoneCleanup(): Promise<PendingTombstoneCleanup | undefined> {
    const tx = this.database.db.transaction('meta', 'readonly');
    const request = tx.objectStore('meta').get(PENDING_TOMBSTONE_CLEANUP_META_KEY);
    const row = await new Promise<{ key: string; value?: unknown } | undefined>(
      (resolve, reject) => {
        request.onsuccess = () => resolve(request.result as { key: string; value?: unknown } | undefined);
        request.onerror = () => reject(request.error);
      },
    );
    await done(tx);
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
    const tx = this.database.db.transaction('meta', 'readwrite');
    acknowledgeCandidateInTx(tx, profileId, identity);
    await done(tx);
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
    const db = this.database;
    const tx = db.db.transaction('meta', 'readwrite');
    const meta = tx.objectStore('meta');
    const request = meta.get(REJECTED_LOG_META_KEY);
    request.onsuccess = () => {
      const value = (request.result as { key: string; value: unknown } | undefined)?.value;
      const previous = Array.isArray(value) ? (value as RejectedLogEntry[]) : [];
      meta.put({
        key: REJECTED_LOG_META_KEY,
        value: [entry, ...previous].slice(0, REJECTED_LOG_MAX),
      });
    };
    await done(tx);
  }

  /** The persistent rejection log, newest first (capped). */
  async listRejectedLog(): Promise<RejectedLogEntry[]> {
    const db = this.database;
    const tx = db.db.transaction('meta', 'readonly');
    const request = tx.objectStore('meta').get(REJECTED_LOG_META_KEY);
    const record = await new Promise<{ key: string; value: unknown } | undefined>(
      (resolve, reject) => {
        request.onsuccess = () => resolve(request.result as { key: string; value: unknown } | undefined);
        request.onerror = () => reject(request.error);
      },
    );
    await done(tx);
    const value = record?.value;
    return Array.isArray(value) ? (value as RejectedLogEntry[]) : [];
  }

  /** Last applied server seq (device-local). */
  async getCursor(): Promise<Cursor> {
    const db = this.database;
    const tx = db.db.transaction('meta', 'readonly');
    const request = tx.objectStore('meta').get(CURSOR_META_KEY);
    const record = await new Promise<{ key: string; value: number } | undefined>(
      (resolve, reject) => {
        request.onsuccess = () => resolve(request.result as { key: string; value: number } | undefined);
        request.onerror = () => reject(request.error);
      },
    );
    await done(tx);
    return record?.value ?? 0;
  }

  async setCursor(seq: number): Promise<void> {
    const db = this.database;
    const tx = db.db.transaction('meta', 'readwrite');
    tx.objectStore('meta').put({ key: CURSOR_META_KEY, value: seq });
    await done(tx);
  }

  /**
   * Last wipe_generation observed by this device (ADR-029, device-local
   * server state next to the cursor). The sync flows send it with every
   * push/pull; a bootstrap/pull response moves it (atomically with the
   * cursor), a push response never does (the gate guarantees request ==
   * response; persisting it without the applied snapshot would mask a wipe).
   */
  async getGeneration(): Promise<number> {
    const db = this.database;
    const tx = db.db.transaction('meta', 'readonly');
    const request = tx.objectStore('meta').get(GENERATION_META_KEY);
    const record = await new Promise<{ key: string; value: number } | undefined>(
      (resolve, reject) => {
        request.onsuccess = () => resolve(request.result as { key: string; value: number } | undefined);
        request.onerror = () => reject(request.error);
      },
    );
    await done(tx);
    return record?.value ?? 0;
  }

  async setGeneration(generation: number): Promise<void> {
    const db = this.database;
    const tx = db.db.transaction('meta', 'readwrite');
    tx.objectStore('meta').put({ key: GENERATION_META_KEY, value: generation });
    await done(tx);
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
    const db = this.database;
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
    const tx = db.db.transaction(['history', 'outbox', 'meta', 'profiles'], 'readwrite');
    const history = tx.objectStore('history');
    // The profile read runs inside the write transaction; the event + op are
    // written from its success callback (no await gap can auto-commit the tx).
    const profileRequest = tx.objectStore('profiles').get(event.profileId);
    profileRequest.onsuccess = () => {
      const epoch =
        event.dataEpoch ?? knownProfileEpoch(profileRequest.result as Profile | undefined);
      const stamped: HistoryEvent = epoch !== undefined ? { ...live, dataEpoch: epoch } : live;
      history.put(stamped);
      const op: OutboxOp = {
        opId: this.#randomId(),
        entity: 'history',
        entityKey: event.eventId,
        fields: { ...stamped },
        ...(epoch !== undefined ? { profileDataEpoch: epoch } : {}),
        createdAt: this.#now(),
      };
      putOpWithQueueOrder(tx, op);
      // Trim inside the transaction: getAll reflects this tx's own writes, and
      // issuing deletes from the request callback keeps the tx active.
      const listing = history.index('startedAt').getAll();
      listing.onsuccess = () => {
        const excess = listing.result.length - this.#historyMaxEvents;
        if (excess > 0) {
          const doomed = (listing.result as HistoryEvent[])
            .slice(0, excess)
            .map((e) => e.eventId);
          for (const eventId of doomed) {
            history.delete(eventId);
          }
        }
      };
    };
    profileRequest.onerror = () => {
      tx.abort();
    };
    await done(tx);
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
    const db = this.database;
    const tx = db.db.transaction(['history', 'outbox', 'meta', 'profiles'], 'readwrite');
    const history = tx.objectStore('history');
    const profiles = tx.objectStore('profiles');
    let missing = false;
    const request = history.get(eventId);
    request.onsuccess = () => {
      const row = request.result as HistoryEvent | undefined;
      if (row === undefined) {
        missing = true;
        return;
      }
      if (row.deleted === true) {
        return;
      }
      const profileRequest = profiles.get(row.profileId);
      profileRequest.onsuccess = () => {
        const epoch =
          row.dataEpoch ?? knownProfileEpoch(profileRequest.result as Profile | undefined);
        const tombstone: HistoryEvent = { ...row, deleted: true };
        history.put(tombstone);
        putOpWithQueueOrder(
          tx,
          deleteTombstoneOp(
            'history',
            row.eventId,
            tombstone,
            epoch,
            opts.opId ?? this.#randomId(),
            this.#now(),
          ),
        );
      };
      profileRequest.onerror = () => tx.abort();
    };
    request.onerror = () => tx.abort();
    await done(tx);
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
    const idbKey: IDBValidKey = [
      key.profileId,
      key.mediaType,
      key.tmdbId,
      key.season,
      key.episode,
    ];
    const db = this.database;
    const tx = db.db.transaction(['progress', 'outbox', 'meta', 'profiles'], 'readwrite');
    const progress = tx.objectStore('progress');
    const profiles = tx.objectStore('profiles');
    let missing = false;
    const request = progress.get(idbKey);
    request.onsuccess = () => {
      const row = request.result as Progress | undefined;
      if (row === undefined) {
        missing = true;
        return;
      }
      if (row.deleted === true) {
        return;
      }
      const profileRequest = profiles.get(row.profileId);
      profileRequest.onsuccess = () => {
        const epoch =
          row.dataEpoch ?? knownProfileEpoch(profileRequest.result as Profile | undefined);
        const tombstone: Progress = { ...row, deleted: true };
        progress.put(tombstone);
        putOpWithQueueOrder(
          tx,
          deleteTombstoneOp(
            'progress',
            progressKey(row),
            tombstone,
            epoch,
            opts.opId ?? this.#randomId(),
            this.#now(),
          ),
        );
      };
      profileRequest.onerror = () => tx.abort();
    };
    request.onerror = () => tx.abort();
    await done(tx);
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
    const db = this.database;
    const tx = db.db.transaction(
      ['history', 'progress', 'outbox', 'meta', 'profiles'],
      'readwrite',
    );
    const historyOs = tx.objectStore('history');
    const progressOs = tx.objectStore('progress');
    const profileRequest = tx.objectStore('profiles').get(profileId);
    profileRequest.onsuccess = () => {
      const fallbackEpoch = knownProfileEpoch(profileRequest.result as Profile | undefined);
      let historyRows: HistoryEvent[] | undefined;
      let progressRows: Progress[] | undefined;
      const queueTombstones = (): void => {
        if (historyRows === undefined || progressRows === undefined) {
          return;
        }
        const ops: OutboxOp[] = [];
        for (const row of historyRows) {
          if (row.deleted === true) {
            continue;
          }
          const tombstone: HistoryEvent = { ...row, deleted: true };
          historyOs.put(tombstone);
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
          if (row.deleted === true) {
            continue;
          }
          const tombstone: Progress = { ...row, deleted: true };
          progressOs.put(tombstone);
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
        stampQueueOrders(tx, ops);
      };
      const historyRequest = historyOs.index('byProfile').getAll(profileId);
      historyRequest.onsuccess = () => {
        historyRows = historyRequest.result as HistoryEvent[];
        queueTombstones();
      };
      const progressRequest = progressOs.index('byProfile').getAll(profileId);
      progressRequest.onsuccess = () => {
        progressRows = progressRequest.result as Progress[];
        queueTombstones();
      };
      historyRequest.onerror = () => tx.abort();
      progressRequest.onerror = () => tx.abort();
    };
    profileRequest.onerror = () => tx.abort();
    await done(tx);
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
    const db = this.database;
    const tx = db.db.transaction('progress', 'readonly');
    const request = tx.objectStore('progress').getAll();
    const rows = await new Promise<Progress[]>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result as Progress[]);
      request.onerror = () => reject(request.error);
    });
    await done(tx);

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
    const db = this.database;
    const tx = db.db.transaction('history', 'readonly');
    const request = tx.objectStore('history').index('startedAt').getAll();
    const rows = await new Promise<HistoryEvent[]>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result as HistoryEvent[]);
      request.onerror = () => reject(request.error);
    });
    await done(tx);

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
    const db = this.database;
    const tx = db.db.transaction(['watchlist', 'outbox', 'meta'], 'readwrite');
    const watchlist = tx.objectStore('watchlist');
    let tombstoneWithoutRevive = false;
    const request = watchlist.get([input.profileId, input.mediaType, input.tmdbId]);
    request.onsuccess = () => {
      const existing = request.result as StoredWatchlistRow | undefined;
      if (existing?.deleted === true && opts.revive !== true) {
        tombstoneWithoutRevive = true;
        return;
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
          status: input.status ?? (isWatchlistStatus(existing.status) ? existing.status : 'added'),
          updatedAt:
            input.updatedAt ??
            (isValidWatchlistTimestamp(existing.updatedAt) ? existing.updatedAt : existing.addedAt),
        };
      }
      const stored: StoredWatchlistRow = { ...row };
      if (!revived && typeof existing?.seq === 'number') {
        stored.seq = existing.seq;
      }
      watchlist.put(stored);
      const entityKey = JSON.stringify([row.profileId, row.mediaType, row.tmdbId]);
      const op: OutboxOp = {
        opId: opts.opId ?? this.#randomId(),
        entity: 'watchlist',
        entityKey,
        fields: { ...row },
        ...(revived ? { revive: true, intent: 'add' } : {}),
        ...(typeof existing?.seq === 'number' ? { baseSeq: existing.seq } : {}),
        createdAt: now,
      };
      // Coalesce consecutive edits to a confirmed live row before sync: a
      // second op with the same baseSeq would conflict with this device's
      // own first write and overwrite the latest value with the first one.
      const outbox = tx.objectStore('outbox');
      const pendingReq = outbox.getAll();
      pendingReq.onsuccess = () => {
        const pending = (pendingReq.result as OutboxOp[])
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
          outbox.put({
            ...pending,
            fields: { ...row },
            ...(pending.baseSeq === undefined && typeof existing?.seq === 'number'
              ? { baseSeq: existing.seq }
              : {}),
          });
          return;
        }
        putOpWithQueueOrder(tx, op);
      };
      pendingReq.onerror = () => tx.abort();
    };
    request.onerror = () => tx.abort();
    await done(tx);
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
    const db = this.database;
    const tx = db.db.transaction('watchlist', 'readonly');
    const request = tx.objectStore('watchlist').index('byProfile').getAll(profileId);
    const rows = await new Promise<WatchlistItem[]>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result as WatchlistItem[]);
      request.onerror = () => reject(request.error);
    });
    await done(tx);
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
