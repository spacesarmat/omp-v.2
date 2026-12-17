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

// ---------- resolveReconciliation (map path; rename lands in Task 7) ----------

export type ReconciliationDecision =
  /**
   * Explicit user confirmation: re-key the local data onto the server
   * profile (§16a candidate confirmation / §16b explicit list choice).
   */
  | { kind: 'map'; serverProfileId: string }
  /**
   * The user renames: the creation op is replaced by a new one under the new
   * name (§16c); the local profile UUID is kept (F1).
   */
  | { kind: 'rename'; newName: string };

export interface ReconciliationResult {
  kind: 'map' | 'rename';
  /** map: the surviving server UUID. rename: the local UUID (unchanged). */
  effectiveProfileId: string;
  /** Ops removed locally as part of the explicit decision. */
  droppedOpIds: string[];
  /** Ops re-attached/stamped and ready to push. */
  rekeyedOpIds: string[];
}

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
 * Resolves a pending default-profile reconciliation with an explicit user
 * decision (ADR-020 §16). The MAP path re-keys the local data onto the
 * server profile ATOMICALLY (one IDB transaction over every affected store,
 * the createProfileInternal pattern): records, outbox ops (the held
 * creation-op and the profile-update ops are dropped with an audit trail -
 * D6.2a/F1: never SILENTLY), the local profile row and the meta pointers.
 *
 * Validation happens BEFORE any write: a failed validation changes nothing.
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
    // Collision against server-confirmed profiles (the UI re-asks): a name
    // another device already owns on the server cannot be taken.
    const existing = await listProfiles(store); // tombstoned excluded
    const normalized = trimmed.toLowerCase();
    const collision = existing.find(
      (p) =>
        p.profileId !== localProfileId &&
        typeof p.dataEpoch === 'string' &&
        p.name.toLowerCase() === normalized,
    );
    if (collision !== undefined) {
      throw new UserDataError(
        'PROFILE_NAME_TAKEN',
        'a server-confirmed profile already uses this name',
      );
    }
    const localRow = await readProfileRow(store, localProfileId);
    if (localRow === undefined || localRow.deleted === true) {
      throw new UserDataError('PROFILE_NOT_FOUND', 'local default profile row is missing');
    }

    const now = Date.now();
    const updated: Profile = { ...localRow, name: trimmed, updatedAt: now };
    const db = store.database;
    const tx = db.db.transaction(['profiles', 'outbox', 'meta'], 'readwrite');

    // 1. The local profile row is renamed in place (UUID unchanged - F1).
    tx.objectStore('profiles').put(updated);

    // 2. The held creation-op AND any stale profile-update ops under the
    //    local UUID are removed: they carry the old name and must not
    //    re-push it after the rename. Audit trail (D6.2a/F1).
    const outbox = tx.objectStore('outbox');
    const ops = await getAllRows<OutboxOp>(outbox);
    const droppedOpIds: string[] = [];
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
      opId: store.nextOpId(),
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
    await done(tx);

    return {
      kind: 'rename',
      effectiveProfileId: localProfileId,
      droppedOpIds,
      rekeyedOpIds: [newOp.opId],
    };
  }

  const localProfileId = pending.localProfileId;
  const serverProfileId = decision.serverProfileId;

  // 1. Validate the target (read-only; nothing changes on failure).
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
  const targetEpoch = target.dataEpoch;

  // 2-5. Atomic re-key across every affected store.
  const db = store.database;
  const tx = db.db.transaction(
    [
      ...COMPOSITE_PROFILE_STORES,
      ...SCALAR_KEY_PROFILE_STORES,
      'outbox',
      'profiles',
      'meta',
    ],
    'readwrite',
  );

  // 2a. Composite-key records: re-key under the server UUID; on a key
  // conflict the server-delivered row (already under the server key) wins
  // and the local duplicate is dropped (LWW / server is the arbiter).
  for (const name of COMPOSITE_PROFILE_STORES) {
    const os = tx.objectStore(name);
    const [keys, rows] = await Promise.all([getAllKeys(os), getAllRows<Record<string, unknown>>(os)]);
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
        os.delete(key); // server version wins; local duplicate dropped
      } else {
        // In-line key: the new key is derived from the value's keyPath fields
        // (the row carries them all; profileId is the replaced part).
        os.put({ ...row, profileId: serverProfileId });
        os.delete(key);
      }
    }
  }

  // 2b. Scalar-key records (history/listId): update the profileId field only.
  for (const name of SCALAR_KEY_PROFILE_STORES) {
    const os = tx.objectStore(name);
    const rows = await getAllRows<Record<string, unknown>>(os);
    for (const row of rows) {
      if (row['profileId'] === localProfileId) {
        os.put({ ...row, profileId: serverProfileId });
      }
    }
  }

  // 3. Outbox: drop the held creation-op and the profile-update ops (audit
  // trail, D6.2a/F1); re-attach the remaining profile-scoped ops; stamp the
  // epoch-less progress/history placeholders (§16 round 15).
  const outbox = tx.objectStore('outbox');
  const ops = await getAllRows<OutboxOp>(outbox);
  const droppedOpIds: string[] = [];
  const rekeyedOpIds: string[] = [];
  const auditEntries: RejectedLogEntry[] = [];
  const at = Date.now();
  for (const op of ops) {
    if (op.entity === 'profile') {
      if (op.opId === pending.opId || op.entityKey === localProfileId) {
        // The server profile is the authority for its own fields (§16 round
        // 7): the explicit decision removes the local creation/update ops.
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
    let entityKey = op.entityKey;
    if (COMPOSITE_KEY_ENTITIES.includes(op.entity)) {
      const parts = JSON.parse(op.entityKey) as unknown[];
      parts[0] = serverProfileId;
      entityKey = JSON.stringify(parts);
    }
    const updated: OutboxOp = { ...op, entityKey, fields: { ...op.fields, profileId: serverProfileId } };
    if (
      op.profileDataEpoch === undefined &&
      (op.entity === 'progress' || op.entity === 'history')
    ) {
      // Placeholder op: stamp the server profile's current epoch so the push
      // queue can send it (epoch-scoped entities never go on the wire
      // without one).
      updated.profileDataEpoch = targetEpoch;
    }
    outbox.put(updated);
    rekeyedOpIds.push(op.opId);
  }

  // Audit trail: bounded rejection log, newest first (logRejection semantics,
  // inside the SAME transaction to keep the decision atomic).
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

  await done(tx);

  return {
    kind: 'map',
    effectiveProfileId: serverProfileId,
    droppedOpIds,
    rekeyedOpIds,
  };
}
