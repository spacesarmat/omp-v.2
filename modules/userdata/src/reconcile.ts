/**
 * Reconciliation of the device default profile (ADR-020 §16 / ADR-030 D2.3).
 *
 * When two devices create «Мой профиль» offline, the second device's
 * creation op is rejected PROFILE_NAME_TAKEN and held (pushQueue branch);
 * the user then maps the local data onto the server profile (map, §16a/§16b)
 * or renames the local profile (§16c) - resolveReconciliation below.
 */

import { UserDataError } from './errors.js';
import {
  ACTIVE_PROFILE_META_KEY,
  listProfiles,
  PROFILE_NAME_MAX,
  PROFILE_NAME_MIN,
} from './profiles.js';
import {
  DEFAULT_PROFILE_META_KEY,
  PENDING_RECONCILIATION_META_KEY,
  putOpWithQueueOrder,
  REJECTED_LOG_MAX,
  REJECTED_LOG_META_KEY,
  type UserDataStore,
} from './store.js';
import type {
  OutboxOp,
  PendingReconciliation,
  Profile,
  RejectedLogEntry,
} from './types.js';

export interface ReconciliationCandidate {
  profileId: string;
  name: string;
  familyVisible: boolean;
  dataEpoch?: string;
}

/**
 * Context for the UI confirmation (ADR-020 §16 round 8: the user sees the
 * target's familyVisible BEFORE confirming the mapping - CWE-200).
 */
export interface ReconciliationContext {
  pending: PendingReconciliation;
  localProfile: Profile | undefined;
  /**
   * Server profile with the same name (map candidate §16a): dataEpoch known
   * (server-confirmed), not deleted, != localProfileId, name matches
   * case-insensitive.
   */
  nameCandidate: ReconciliationCandidate | undefined;
  /** All other server-confirmed personal profiles (fallback choice §16b). */
  candidates: ReconciliationCandidate[];
}

function toCandidate(profile: Profile): ReconciliationCandidate {
  return {
    profileId: profile.profileId,
    name: profile.name,
    familyVisible: profile.familyVisible,
    ...(typeof profile.dataEpoch === 'string' ? { dataEpoch: profile.dataEpoch } : {}),
  };
}

/**
 * Builds the confirmation context for a pending reconciliation; undefined
 * when nothing is pending. Only server-confirmed profiles (dataEpoch is a
 * string - server-assigned, delivered by sync) are candidates; the local
 * profile and tombstoned rows never are.
 */
export async function getReconciliationContext(
  store: UserDataStore,
): Promise<ReconciliationContext | undefined> {
  const pending = await store.getPendingReconciliation();
  if (pending === undefined) {
    return undefined;
  }
  const profiles = await listProfiles(store); // tombstoned excluded
  const localProfile = profiles.find((p) => p.profileId === pending.localProfileId);
  const serverConfirmed = profiles.filter(
    (p) => p.profileId !== pending.localProfileId && typeof p.dataEpoch === 'string',
  );
  const normalizedLocalName = pending.localName.toLowerCase();
  const nameCandidate = serverConfirmed.find(
    (p) => p.name.toLowerCase() === normalizedLocalName,
  );
  return {
    pending,
    localProfile,
    nameCandidate: nameCandidate === undefined ? undefined : toCandidate(nameCandidate),
    candidates: serverConfirmed.map(toCandidate),
  };
}

// ---------- resolveReconciliation (map + rename paths; tasks 6-7) ----------

export type ReconciliationDecision =
  /**
   * Explicit user confirmation: re-key the local data onto the server
   * profile (§16a candidate confirmation / §16b explicit list choice).
   */
  | {
      kind: 'map';
      serverProfileId: string;
      /**
       * The target's familyVisible the user SAW when confirming (ADR-020 §16
       * round 8, CWE-200 mitigation; CodeRabbit Major PR #55): the mapping
       * transaction re-checks it against the live row - a visibility change
       * since the confirmation requires a fresh one.
       */
      targetFamilyVisible: boolean;
    }
  /**
   * The user renames: the creation op is replaced by a new one under the new
   * name (§16c); the local profile UUID is kept (F1).
   */
  | { kind: 'rename'; newName: string };

export type ReconciliationResult =
  | {
      status: 'resolved';
      kind: 'map' | 'rename';
      /** map: the surviving server UUID. rename: the local UUID (unchanged). */
      effectiveProfileId: string;
      /** Ops removed locally as part of the explicit decision. */
      droppedOpIds: string[];
      /**
       * Ops re-attached/stamped and ready to push. MAP re-keys each op under
       * a FRESH opId (CodeRabbit Major, PR #55): a stale push snapshot must
       * never acknowledge-delete the re-keyed op by its old id.
       */
      rekeyedOpIds: string[];
    }
  /**
   * The map target's familyVisible changed since the user's confirmation
   * (CodeRabbit Major PR #55): nothing moved and the pending decision is IN
   * PLACE - the UI must show the target's current visibility and ask again.
   */
  | {
      status: 'confirmation-required';
      kind: 'map';
      targetProfileId: string;
      /** The target's LIVE familyVisible (changed since the confirmation). */
      targetFamilyVisible: boolean;
    };

/** Profile-scoped entities whose IDB key starts with the profileId. */
const COMPOSITE_PROFILE_STORES: readonly string[] = [
  'progress',
  'watchlist',
  'favorites',
  'ratings',
  'prefs',
];
/** Profile-scoped entities whose record key is scalar (field-only re-key). */
const SCALAR_KEY_PROFILE_STORES: readonly string[] = ['history', 'lists'];
/** Outbox entities whose composite entityKey starts with the profileId. */
const COMPOSITE_KEY_ENTITIES: readonly string[] = [
  'progress',
  'watchlist',
  'favorites',
  'ratings',
  'prefs',
];

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
    tx.onerror = () => reject(tx.error ?? new Error('error'));
  });
}

function getAllKeys(os: IDBObjectStore): Promise<IDBValidKey[]> {
  return new Promise((resolve, reject) => {
    const req = os.getAllKeys();
    req.onsuccess = () => resolve(req.result as IDBValidKey[]);
    req.onerror = () => reject(req.error);
  });
}

function getAllRows<T>(os: IDBObjectStore): Promise<T[]> {
  return new Promise((resolve, reject) => {
    const req = os.getAll();
    req.onsuccess = () => resolve(req.result as T[]);
    req.onerror = () => reject(req.error);
  });
}

/**
 * Appends audit entries to the bounded persistent rejection log (newest
 * first - `entries` must already be in newest-first order), INSIDE the
 * caller's transaction so the reconciliation decision stays atomic
 * (logRejection semantics, D6.2a/F1: never SILENTLY).
 */
async function appendAuditTrail(
  tx: IDBTransaction,
  entries: readonly RejectedLogEntry[],
): Promise<void> {
  if (entries.length === 0) {
    return;
  }
  const meta = tx.objectStore('meta');
  const request = meta.get(REJECTED_LOG_META_KEY);
  const previous = await new Promise<RejectedLogEntry[]>((resolve, reject) => {
    request.onsuccess = () => {
      const value = (request.result as { key: string; value: unknown } | undefined)?.value;
      resolve(Array.isArray(value) ? (value as RejectedLogEntry[]) : []);
    };
    request.onerror = () => reject(request.error);
  });
  meta.put({
    key: REJECTED_LOG_META_KEY,
    value: [...entries, ...previous].slice(0, REJECTED_LOG_MAX),
  });
}

async function readProfileRow(
  store: UserDataStore,
  profileId: string,
): Promise<Profile | undefined> {
  const db = store.database;
  const tx = db.db.transaction('profiles', 'readonly');
  const request = tx.objectStore('profiles').get(profileId);
  const row = await new Promise<Profile | undefined>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result as Profile | undefined);
    request.onerror = () => reject(request.error);
  });
  await done(tx);
  return row;
}

/**
 * True when two pending-reconciliation snapshots are identical on EVERY
 * field (Greptile P1 / CodeRabbit Major, PR #55): a concurrent resolve that
 * consumed or REPLACED the pending record must be detected inside the write
 * transaction, so only one decision can ever take effect.
 */
function pendingMatches(
  a: PendingReconciliation | undefined,
  b: PendingReconciliation | undefined,
): boolean {
  if (a === undefined || b === undefined) {
    return a === undefined && b === undefined;
  }
  return (
    a.opId === b.opId &&
    a.localProfileId === b.localProfileId &&
    a.localName === b.localName &&
    a.rejectedAt === b.rejectedAt
  );
}

/** Reads the pending reconciliation INSIDE an open transaction (E). */
function readPendingInTx(tx: IDBTransaction): Promise<PendingReconciliation | undefined> {
  const request = tx.objectStore('meta').get(PENDING_RECONCILIATION_META_KEY);
  return new Promise((resolve, reject) => {
    request.onsuccess = () => {
      const value = (request.result as { key: string; value: unknown } | undefined)?.value;
      resolve(
        typeof value === 'object' && value !== null
          ? (value as PendingReconciliation)
          : undefined,
      );
    };
    request.onerror = () => reject(request.error);
  });
}

/**
 * Runs `body` inside ONE readwrite transaction and guarantees atomicity on
 * failure (Greptile P1 / CodeRabbit Major, PR #55): a throw AFTER writes were
 * queued must never let the transaction commit partially - abort it, wait for
 * the rollback to settle, then rethrow the original error. The settlement
 * watcher is armed ONCE at transaction start: done()-style handlers re-armed
 * on an already-settled transaction would never fire (the events are gone),
 * so the abort path must not call done() a second time.
 */
async function inWriteTransaction<T>(
  store: UserDataStore,
  stores: readonly string[],
  body: (tx: IDBTransaction) => Promise<T>,
): Promise<T> {
  const db = store.database;
  const tx = db.db.transaction(stores as string[], 'readwrite');
  const settled = new Promise<void>((resolve) => {
    tx.addEventListener('complete', () => resolve(), { once: true });
    tx.addEventListener('abort', () => resolve(), { once: true });
    tx.addEventListener('error', () => resolve(), { once: true });
  });
  try {
    const result = await body(tx);
    await done(tx);
    return result;
  } catch (error) {
    try {
      tx.abort();
    } catch {
      // Already settled (errored or completed): nothing left to abort.
    }
    await settled; // the rollback is complete before the error surfaces
    throw error;
  }
}

/**
 * Internal (I): the map target's familyVisible changed between the user's
 * confirmation and the mapping transaction. NOT a UserDataError - the caller
 * translates it into a `confirmation-required` result: data and pending stay
 * in place (ADR-020 §16 requires confirming the target's visibility).
 */
class TargetVisibilityChanged extends Error {
  constructor(readonly target: Profile) {
    super('reconciliation target familyVisible changed since confirmation');
    this.name = 'TargetVisibilityChanged';
  }
}

/**
 * Resolves a pending default-profile reconciliation with an explicit user
 * decision (ADR-020 §16). The MAP path re-keys the local data onto the
 * server profile ATOMICALLY (one IDB transaction over every affected store,
 * the createProfileInternal pattern): records, outbox ops (the held
 * creation-op and the profile-update ops are dropped with an audit trail -
 * D6.2a/F1: never SILENTLY), the local profile row and the meta pointers.
 *
 * Validation happens BEFORE any write: a failed validation changes nothing.
 * The pending decision is RE-READ inside every write transaction and
 * compared field-by-field (RECONCILIATION_STALE): only the decision matching
 * the CURRENT pending record can take effect. A map target whose
 * familyVisible changed since the user's confirmation yields
 * `confirmation-required` instead of moving anything. The SOURCE row is
 * re-validated INSIDE the same transaction (PR #55 review fixes): a source
 * deleted or tombstoned between the reads aborts the decision
 * (PROFILE_NOT_FOUND - its queued deletion op survives), and a source that
 * turned out to be server-confirmed aborts the MAP
 * (RECONCILIATION_SUPERSEDED - a sibling write created the UUID
 * server-side, so creation-only mapping is invalid).
 */
export async function resolveReconciliation(
  store: UserDataStore,
  decision: ReconciliationDecision,
): Promise<ReconciliationResult> {
  const pending = await store.getPendingReconciliation();
  if (pending === undefined) {
    throw new UserDataError(
      'RECONCILIATION_NOT_PENDING',
      'no reconciliation is pending',
    );
  }
  if (decision.kind === 'rename') {
    // §16c / ADR-030 D2.3c: the user renames instead of mapping. The local
    // default profile's UUID is KEPT (F1: it is pushed as a real profile,
    // not a placeholder); the held creation-op is replaced by a fresh one
    // under the new name. All validation happens BEFORE any write.
    const trimmed = decision.newName.trim();
    if (trimmed.length < PROFILE_NAME_MIN || trimmed.length > PROFILE_NAME_MAX) {
      throw new UserDataError(
        'INVALID_INPUT',
        `profile name must be ${String(PROFILE_NAME_MIN)}-${String(PROFILE_NAME_MAX)} characters`,
      );
    }
    const localProfileId = pending.localProfileId;
    // Collision against EVERY live local profile - not only server-confirmed
    // ones (CodeRabbit Minor, PR #55): an offline-created profile without a
    // dataEpoch must block the name just as it blocks createProfile (the
    // local uniqueness contract, profiles.ts); otherwise the rename would
    // commit a duplicate local name and, when the older creation op applies,
    // the server would reject the renamed profile back into reconciliation.
    // The source profile itself stays excluded (renaming in place is valid).
    const existing = await listProfiles(store); // tombstoned excluded
    const normalized = trimmed.toLowerCase();
    const collision = existing.find(
      (p) => p.profileId !== localProfileId && p.name.toLowerCase() === normalized,
    );
    if (collision !== undefined) {
      throw new UserDataError(
        'PROFILE_NAME_TAKEN',
        'a profile with this name already exists',
      );
    }
    const localRow = await readProfileRow(store, localProfileId);
    if (localRow === undefined || localRow.deleted === true) {
      throw new UserDataError('PROFILE_NOT_FOUND', 'local default profile row is missing');
    }

    const now = Date.now();
    // nextOpId() is SYNCHRONOUS (a counter): draw the fresh op id BEFORE the
    // write transaction opens, so the tx body never depends on store state
    // that could change mid-flight.
    const newOpId = store.nextOpId();

    const droppedOpIds: string[] = [];
    await inWriteTransaction(store, ['profiles', 'outbox', 'meta'], async (tx) => {
      // E: re-read the pending reconciliation INSIDE the write transaction
      // (raw request on the same tx, NOT a nested store call): a concurrent
      // resolve that consumed or REPLACED the pending record makes this
      // decision stale - abort before any mutation.
      const livePending = await readPendingInTx(tx);
      if (!pendingMatches(livePending, pending)) {
        throw new UserDataError(
          'RECONCILIATION_STALE',
          'the pending reconciliation changed while the decision was being applied',
        );
      }

      // k0S / CodeRabbit Major (PR #55): the SOURCE row is re-read INSIDE
      // the write transaction (TOCTOU): deleteProfile commits a tombstone +
      // a deletion op WITHOUT clearing pending, so the deletion may land
      // BETWEEN the readonly lookup above and this tx. Renaming from the
      // pre-tx snapshot would resurrect the deleted row AND silently drop
      // the deletion op - reject instead, before ANY mutation.
      const sourceRequest = tx.objectStore('profiles').get(localProfileId);
      const liveSource = await new Promise<Profile | undefined>((resolve, reject) => {
        sourceRequest.onsuccess = () => resolve(sourceRequest.result as Profile | undefined);
        sourceRequest.onerror = () => reject(sourceRequest.error);
      });
      if (liveSource === undefined || liveSource.deleted === true) {
        throw new UserDataError(
          'PROFILE_NOT_FOUND',
          'local default profile row is missing or tombstoned',
        );
      }

      // 1. The local profile row is renamed in place (UUID unchanged - F1),
      // built from the LIVE source row (the pre-tx snapshot may be stale).
      const updated: Profile = { ...liveSource, name: trimmed, updatedAt: now };
      tx.objectStore('profiles').put(updated);

      // 2. The held creation-op AND any stale profile-update ops under the
      //    local UUID are removed: they carry the old name and must not
      //    re-push it after the rename. Audit trail (D6.2a/F1).
      const outbox = tx.objectStore('outbox');
      const ops = await getAllRows<OutboxOp>(outbox);
      const auditEntries: RejectedLogEntry[] = [];
      for (const op of ops) {
        if (op.entity === 'profile' && op.entityKey === localProfileId) {
          outbox.delete(op.opId);
          droppedOpIds.push(op.opId);
          auditEntries.push({
            opId: op.opId,
            entity: 'profile',
            entityKey: op.entityKey,
            code: 'RECONCILED_RENAMED',
            at: now,
          });
        }
      }

      // 3. The fresh creation op under the LOCAL UUID with the new name
      //    (queue order via the existing stampQueueOrders pattern).
      const newOp: OutboxOp = {
        opId: newOpId,
        entity: 'profile',
        entityKey: localProfileId,
        fields: { ...updated },
        createdAt: now,
      };
      putOpWithQueueOrder(tx, newOp);

      // 4. The pending reconciliation is consumed; audit trail inside the
      //    SAME transaction (bounded, newest first).
      tx.objectStore('meta').delete(PENDING_RECONCILIATION_META_KEY);
      await appendAuditTrail(tx, auditEntries.reverse());
    });

    return {
      status: 'resolved',
      kind: 'rename',
      effectiveProfileId: localProfileId,
      droppedOpIds,
      rekeyedOpIds: [newOpId],
    };
  }

  const localProfileId = pending.localProfileId;
  const serverProfileId = decision.serverProfileId;
  const confirmedFamilyVisible = decision.targetFamilyVisible;

  // 1. Validate the target (read-only fast-fail; nothing changes on failure).
  //    The mapping transaction RE-READS the row and re-validates it inside
  //    its own snapshot (G): a target deleted, tombstoned or epoch-stripped
  //    between the two reads must not slip the mapping through.
  const target = await readProfileRow(store, serverProfileId);
  if (target === undefined || target.deleted === true) {
    throw new UserDataError('PROFILE_NOT_FOUND', 'reconciliation target profile not found');
  }
  if (typeof target.dataEpoch !== 'string') {
    throw new UserDataError(
      'INVALID_INPUT',
      'reconciliation target has no confirmed dataEpoch',
    );
  }
  if (serverProfileId === localProfileId) {
    throw new UserDataError('INVALID_INPUT', 'reconciliation target is the local profile');
  }

  // 2-5. Atomic re-key across every affected store: ONE transaction, aborted
  // as a whole on ANY throw (inWriteTransaction) - records, outbox ops, the
  // local profile row and the meta pointers move together or not at all.
  const droppedOpIds: string[] = [];
  const rekeyedOpIds: string[] = [];
  const at = Date.now();
  try {
    await inWriteTransaction(
      store,
      [...COMPOSITE_PROFILE_STORES, ...SCALAR_KEY_PROFILE_STORES, 'outbox', 'profiles', 'meta'],
      async (tx) => {
        // E: re-read the pending reconciliation INSIDE the write transaction
        // (raw request on the same tx, NOT a nested store call): a concurrent
        // resolve that consumed or REPLACED the pending record makes this
        // decision stale - abort before any mutation.
        const livePending = await readPendingInTx(tx);
        if (!pendingMatches(livePending, pending)) {
          throw new UserDataError(
            'RECONCILIATION_STALE',
            'the pending reconciliation changed while the decision was being applied',
          );
        }

        // G: the target row is re-read inside the transaction and re-validated
        // against the transaction's snapshot; stamping below uses the LIVE
        // epoch from this row (never the pre-tx read).
        const targetRequest = tx.objectStore('profiles').get(serverProfileId);
        const liveTarget = await new Promise<Profile | undefined>((resolve, reject) => {
          targetRequest.onsuccess = () => resolve(targetRequest.result as Profile | undefined);
          targetRequest.onerror = () => reject(targetRequest.error);
        });
        if (liveTarget === undefined || liveTarget.deleted === true) {
          throw new UserDataError('PROFILE_NOT_FOUND', 'reconciliation target profile not found');
        }
        if (typeof liveTarget.dataEpoch !== 'string') {
          throw new UserDataError(
            'INVALID_INPUT',
            'reconciliation target has no confirmed dataEpoch',
          );
        }
        // I: the target's familyVisible must STILL be what the user saw when
        // confirming (ADR-020 §16 round 8, CWE-200): a change since the
        // confirmation requires a fresh one - abort and report
        // confirmation-required with the LIVE value.
        if (liveTarget.familyVisible !== confirmedFamilyVisible) {
          throw new TargetVisibilityChanged(liveTarget);
        }
        const targetEpoch = liveTarget.dataEpoch;

        // k0S / CodeRabbit Major (PR #55): the SOURCE (local default profile)
        // is re-read INSIDE the transaction: deleteProfile tombstones it and
        // queues its deletion op WITHOUT clearing pending, so a deletion
        // committing after the readonly validation would otherwise be
        // consumed by this decision - step 3 drops EVERY profile op under the
        // local UUID (including the deletion) and re-keys activity from the
        // deleted source. Reject a missing or tombstoned source BEFORE any
        // mutation; the pending record survives for the deletion flow.
        const sourceRequest = tx.objectStore('profiles').get(localProfileId);
        const liveSource = await new Promise<Profile | undefined>((resolve, reject) => {
          sourceRequest.onsuccess = () => resolve(sourceRequest.result as Profile | undefined);
          sourceRequest.onerror = () => reject(sourceRequest.error);
        });
        if (liveSource === undefined || liveSource.deleted === true) {
          throw new UserDataError(
            'PROFILE_NOT_FOUND',
            'local default profile row is missing or tombstoned',
          );
        }
        // k0h / CodeRabbit Major (PR #55): a CONFIRMED source (dataEpoch is a
        // string) means a successful sibling profile write created this UUID
        // server-side (the local epoch arrived after the rejection) - the
        // creation-only mapping is INVALID: it would delete the local row of
        // a profile that is live server-side. Reject; the pending record
        // stays in place for a corrected resolution (the profile is no longer
        // a creation-only candidate).
        if (typeof liveSource.dataEpoch === 'string') {
          throw new UserDataError(
            'RECONCILIATION_SUPERSEDED',
            'the local profile is server-confirmed; creation-only mapping no longer applies',
          );
        }

        // 2a. Composite-key records: re-key under the server UUID; on a key
        // conflict the server-delivered row (already under the server key)
        // wins and the local duplicate is dropped (LWW / server is the
        // arbiter). The lost IDB keys are recorded per store (H): dependent
        // outbox ops must be DROPPED, not re-keyed - a pure existence check
        // in step 3 would be wrong because re-keyed rows also exist under
        // the server key.
        const lostByEntity = new Map<string, Set<string>>();
        for (const name of COMPOSITE_PROFILE_STORES) {
          const os = tx.objectStore(name);
          const [keys, rows] = await Promise.all([
            getAllKeys(os),
            getAllRows<Record<string, unknown>>(os),
          ]);
          for (let i = 0; i < keys.length; i += 1) {
            const key = keys[i];
            const row = rows[i];
            if (key === undefined || row === undefined) {
              continue;
            }
            const parts = Array.isArray(key) ? key : [];
            if (String(parts[0]) !== localProfileId) {
              continue;
            }
            const newKey = [serverProfileId, ...parts.slice(1)];
            const existing = await new Promise<unknown>((resolve, reject) => {
              const req = os.get(newKey as IDBValidKey);
              req.onsuccess = () => resolve(req.result);
              req.onerror = () => reject(req.error);
            });
            if (existing !== undefined) {
              // The schema keyPath order matches compositeKey()'s parts
              // order, so JSON.stringify(key) === the entityKey of the op
              // that produced this row (group H correlation).
              let lost = lostByEntity.get(name);
              if (lost === undefined) {
                lost = new Set();
                lostByEntity.set(name, lost);
              }
              lost.add(JSON.stringify(key));
              os.delete(key); // server version wins; local duplicate dropped
            } else {
              // In-line key: the new key is derived from the value's keyPath
              // fields (the row carries them all; profileId is the replaced
              // part).
              const moved: Record<string, unknown> = { ...row, profileId: serverProfileId };
              // k0X / CodeRabbit Major (PR #55): an epoch-less progress row
              // moved under the target key carries the target's LIVE epoch -
              // stamped in the SAME transaction as its retained op. Without
              // it a later live wipe marker would SKIP the epoch-less row
              // (isStaleRowEpoch keeps rows without an epoch) while identical
              // activity written under the target epoch IS removed - the
              // survivor would contradict the server. Existing epochs are
              // preserved; server-winning rows (the branch above) are never
              // touched.
              if (name === 'progress' && typeof moved['dataEpoch'] !== 'string') {
                moved['dataEpoch'] = targetEpoch;
              }
              os.put(moved);
              os.delete(key);
            }
          }
        }

        // 2b. Scalar-key records (history/listId): update the profileId field
        // only (their record keys carry no profileId; nothing is lost).
        for (const name of SCALAR_KEY_PROFILE_STORES) {
          const os = tx.objectStore(name);
          const rows = await getAllRows<Record<string, unknown>>(os);
          for (const row of rows) {
            if (row['profileId'] === localProfileId) {
              const moved: Record<string, unknown> = { ...row, profileId: serverProfileId };
              // k0X / CodeRabbit Major (PR #55): the same epoch stamping as
              // 2a for the epoch-scoped history rows (lists carry no epoch).
              if (name === 'history' && typeof moved['dataEpoch'] !== 'string') {
                moved['dataEpoch'] = targetEpoch;
              }
              os.put(moved);
            }
          }
        }

        // 3. Outbox: drop the held creation-op and the profile-update ops
        // (audit trail, D6.2a/F1); drop ops whose row was LOST to a
        // server-delivered duplicate (H); re-attach the remaining
        // profile-scoped ops; stamp the epoch-less progress/history
        // placeholders (§16 round 15).
        const outbox = tx.objectStore('outbox');
        const ops = await getAllRows<OutboxOp>(outbox);
        const auditEntries: RejectedLogEntry[] = [];
        for (const op of ops) {
          if (op.entity === 'profile') {
            if (op.opId === pending.opId || op.entityKey === localProfileId) {
              // The server profile is the authority for its own fields (§16
              // round 7): the explicit decision removes the local
              // creation/update ops.
              outbox.delete(op.opId);
              droppedOpIds.push(op.opId);
              auditEntries.push({
                opId: op.opId,
                entity: 'profile',
                entityKey: op.entityKey,
                code: 'RECONCILED_MAPPED',
                at,
              });
            }
            continue;
          }
          if (op.fields['profileId'] !== localProfileId) {
            continue; // account-level / list-owned op: untouched
          }
          // H: this op's row was replaced by the server-delivered duplicate
          // (step 2a): re-keying or stamping it would resurrect local data
          // the explicit decision already discarded. Drop it with its own
          // audit code (D6.2a/F1: never SILENTLY).
          const lost = lostByEntity.get(op.entity);
          if (lost !== undefined && lost.has(op.entityKey)) {
            outbox.delete(op.opId);
            droppedOpIds.push(op.opId);
            auditEntries.push({
              opId: op.opId,
              entity: op.entity,
              entityKey: op.entityKey,
              code: 'RECONCILED_MAPPED_SERVER_WINS',
              at,
            });
            continue;
          }
          let entityKey = op.entityKey;
          if (COMPOSITE_KEY_ENTITIES.includes(op.entity)) {
            // A malformed composite entityKey throws HERE, inside the
            // transaction: the whole mapping aborts (F) - nothing moves and
            // the pending decision stays in place for a corrected retry.
            const parts = JSON.parse(op.entityKey) as unknown[];
            parts[0] = serverProfileId;
            entityKey = JSON.stringify(parts);
          }
          // Fresh identity (CodeRabbit Major, PR #55): a concurrent push may
          // hold a SNAPSHOT of this op under the local UUID. Re-keying under
          // the SAME opId would let that stale snapshot's acknowledgment
          // delete the re-keyed op (ackOps deletes by opId) - the mapped op
          // would be lost before it ever reaches the target. The op is
          // removed under its old key and re-queued under a FRESH one; the
          // result reports the new ids. (The push queue additionally
          // re-checks snapshot liveness before the wire; nextOpId() is a
          // synchronous random draw - safe inside the tx, and an aborted
          // mapping only wastes the draw, never reuses an id.)
          const freshOpId = store.nextOpId();
          const updated: OutboxOp = {
            ...op,
            opId: freshOpId,
            entityKey,
            fields: { ...op.fields, profileId: serverProfileId },
          };
          if (
            op.profileDataEpoch === undefined &&
            (op.entity === 'progress' || op.entity === 'history')
          ) {
            // Placeholder op: stamp the target's LIVE epoch (G) so the push
            // queue can send it (epoch-scoped entities never go on the wire
            // without one).
            updated.profileDataEpoch = targetEpoch;
          }
          outbox.delete(op.opId);
          outbox.put(updated);
          rekeyedOpIds.push(freshOpId);
        }

        // Audit trail: bounded rejection log, newest first (logRejection
        // semantics, inside the SAME transaction to keep the decision
        // atomic).
        await appendAuditTrail(tx, auditEntries.reverse());

        // 4. The local default-profile row is removed (the local UUID is
        // discarded - D2.2/F1; the row never synced, no tombstone needed).
        tx.objectStore('profiles').delete(localProfileId);

        // 5. Meta: active + default profile point at the server profile; the
        // pending reconciliation is consumed.
        const meta = tx.objectStore('meta');
        meta.put({ key: ACTIVE_PROFILE_META_KEY, value: serverProfileId });
        meta.put({ key: DEFAULT_PROFILE_META_KEY, value: serverProfileId });
        meta.delete(PENDING_RECONCILIATION_META_KEY);
      },
    );
  } catch (error) {
    // I: translate the visibility-change signal into a confirmation-required
    // result OUTSIDE the (aborted) transaction: data and the pending decision
    // are untouched; the UI shows the target's LIVE visibility and asks
    // again. Every other error propagates after the rollback settled.
    if (error instanceof TargetVisibilityChanged) {
      return {
        status: 'confirmation-required',
        kind: 'map',
        targetProfileId: error.target.profileId,
        targetFamilyVisible: error.target.familyVisible,
      };
    }
    throw error;
  }

  return {
    status: 'resolved',
    kind: 'map',
    effectiveProfileId: serverProfileId,
    droppedOpIds,
    rekeyedOpIds,
  };
}
