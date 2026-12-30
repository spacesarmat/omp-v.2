/**
 * Transaction helpers shared by store and domain modules.
 *
 * Every helper runs inside the caller's StorageTransaction so the data write,
 * the outbox op and the sync-state update commit or abort together.
 */

import type { OutboxOp, Profile, SyncState } from '../types.js';
import {
  CURSOR_META_KEY,
  GENERATION_META_KEY,
  normalizeSyncState,
  parseCandidates,
  PENDING_TOMBSTONE_CLEANUP_META_KEY,
  RECOVERY_OBSERVED_META_KEY,
  SYNC_STATE_META_KEY,
  type PendingTombstoneCleanup,
} from './syncMeta.js';
import type { StorageDatabase, StorageTransaction } from './types.js';

/** Device default profile id meta key (re-exported by store.ts). */
export const DEFAULT_PROFILE_META_KEY = 'defaultProfileId';

/** Live personal profiles (tombstoned excluded), oldest first. */
export async function listProfilesInStorage(
  storage: StorageDatabase,
): Promise<Profile[]> {
  const rows = await storage.transaction('profiles', 'readonly', (tx) =>
    tx.getAll<Profile>('profiles'),
  );
  return rows
    .filter((p) => p.deleted !== true)
    .sort(
      (a, b) =>
        a.createdAt - b.createdAt ||
        (a.profileId < b.profileId ? -1 : a.profileId > b.profileId ? 1 : 0),
    );
}

/** Reads the device default profile id from a captured storage handle. */
export async function getDefaultProfileIdInStorage(
  storage: StorageDatabase,
): Promise<string | undefined> {
  const record = await storage.transaction('meta', 'readonly', (tx) =>
    tx.get<{ key: string; value?: unknown }>('meta', DEFAULT_PROFILE_META_KEY),
  );
  const value = record?.value;
  return typeof value === 'string' ? value : undefined;
}

/** Stamps the device default profile id on a captured storage handle. */
export async function setDefaultProfileIdInStorage(
  storage: StorageDatabase,
  profileId: string,
): Promise<void> {
  await storage.transaction('meta', 'readwrite', (tx) =>
    tx.put('meta', { key: DEFAULT_PROFILE_META_KEY, value: profileId }),
  );
}

/**
 * Records observed deletions/wipes inside the caller's transaction (the
 * transaction MUST include the 'meta' store). Pull/bootstrap call this in
 * the same atomic apply that writes the tombstone/wipe-marker row.
 */
export async function markProfilesRecoveryObservedInTx(
  tx: StorageTransaction,
  profileIds: readonly string[],
): Promise<void> {
  if (profileIds.length === 0) {
    return;
  }
  const row = await tx.get<{ key: string; value?: unknown }>(
    'meta',
    RECOVERY_OBSERVED_META_KEY,
  );
  const existing = Array.isArray(row?.value)
    ? (row.value as unknown[]).filter((p): p is string => typeof p === 'string')
    : [];
  const merged = [...new Set([...existing, ...profileIds])];
  await tx.put('meta', { key: RECOVERY_OBSERVED_META_KEY, value: merged });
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
export async function mergePendingTombstoneCleanupInTx(
  tx: StorageTransaction,
  add: ReadonlyArray<{ profileId: string; tombstoneSeq: number }>,
  remove: readonly string[],
  boundary: number | undefined,
): Promise<void> {
  const row = await tx.get<{ key: string; value?: unknown }>(
    'meta',
    PENDING_TOMBSTONE_CLEANUP_META_KEY,
  );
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
      await tx.delete('meta', PENDING_TOMBSTONE_CLEANUP_META_KEY);
    }
    return;
  }
  await tx.put('meta', {
    key: PENDING_TOMBSTONE_CLEANUP_META_KEY,
    value: { candidates: existing },
  });
}

/**
 * Reads the device sync state inside the caller's transaction. Used by the
 * pull page apply to gate the wipe-marker epochs without leaving the
 * transaction (CodeRabbit Major, PR #41 round 8).
 */
export async function readSyncStateInTx(
  tx: StorageTransaction,
): Promise<SyncState> {
  const row = await tx.get<{ key: string; value: unknown }>(
    'meta',
    SYNC_STATE_META_KEY,
  );
  return normalizeSyncState(row);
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
export async function recordAppliedWipeEpochsInTx(
  tx: StorageTransaction,
  entries: ReadonlyArray<{ profileId: string; epoch: string }>,
): Promise<void> {
  if (entries.length === 0) {
    return;
  }
  const row = await tx.get<{ key: string; value: unknown }>(
    'meta',
    SYNC_STATE_META_KEY,
  );
  const state = normalizeSyncState(row);
  for (const { profileId, epoch } of entries) {
    state.appliedWipeEpochs[profileId] = epoch;
  }
  await tx.put('meta', { key: SYNC_STATE_META_KEY, value: state });
}

/**
 * Stamps op.queueOrder from the persistent monotonic counter and puts the op
 * into the outbox. The meta read/write happens inside the caller's
 * transaction, so counter values are never skipped or reused, and the order
 * survives app restarts (spec: counter, not clocks). Every op-writing path
 * (store + profile/torrent/mediaLink modules) MUST use this so the replay
 * order is total and monotonic (task 3.1).
 */
export async function putOpWithQueueOrder(
  tx: StorageTransaction,
  op: OutboxOp,
): Promise<void> {
  await stampQueueOrders(tx, [op]);
}

/**
 * Batch variant for transactions that queue several ops at once (e.g.
 * torrent upsert queues a torrent op plus an optional media-link op): the
 * counter is read once and every op receives the next value in array order.
 */
export async function stampQueueOrders(
  tx: StorageTransaction,
  ops: readonly OutboxOp[],
): Promise<void> {
  if (ops.length === 0) {
    return;
  }
  const row = await tx.get<{ key: string; value: unknown }>(
    'meta',
    SYNC_STATE_META_KEY,
  );
  const state = normalizeSyncState(row);
  for (const op of ops) {
    state.queueCounter += 1;
    op.queueOrder = state.queueCounter;
    await tx.put('outbox', op);
  }
  await tx.put('meta', { key: SYNC_STATE_META_KEY, value: state });
}

/**
 * Writes the sync cursor inside the caller's transaction (the transaction
 * MUST include the 'meta' store). Used by the pull/bootstrap application,
 * which advances the cursor atomically together with the data it applies
 * (spec: pull/bootstrap responses move the cursor; push cursors do not).
 */
export async function setCursorInTx(
  tx: StorageTransaction,
  seq: number,
): Promise<void> {
  await tx.put('meta', { key: CURSOR_META_KEY, value: seq });
}

/**
 * Reads the sync cursor inside the caller's transaction. Used to compare a
 * bootstrap snapshot's cursor against the committed cursor atomically with the
 * replacement, so a stale snapshot can be rejected instead of pairing old
 * rows with a newer cursor (CodeRabbit Major, PR #41).
 */
export async function readCursorInTx(tx: StorageTransaction): Promise<number> {
  const row = await tx.get<{ key: string; value?: unknown }>(
    'meta',
    CURSOR_META_KEY,
  );
  return typeof row?.value === 'number' ? row.value : 0;
}

/**
 * Writes the wipe generation inside the caller's transaction (the transaction
 * MUST include the 'meta' store). Used by the bootstrap application, which
 * commits the generation atomically with the snapshot and cursor it applies
 * (ADR-029): an interrupted apply must never leave the generation of an
 * unapplied snapshot behind.
 */
export async function setGenerationInTx(
  tx: StorageTransaction,
  generation: number,
): Promise<void> {
  await tx.put('meta', { key: GENERATION_META_KEY, value: generation });
}

/**
 * Reads the wipe generation inside the caller's transaction. Used to compare
 * a bootstrap response's generation against the stored one atomically with
 * the replacement, so a wipe snapshot (a DIFFERENT generation, possibly a
 * lower cursor) is applied instead of being rejected by the stale-cursor
 * guard (ADR-029; CodeRabbit Major, PR #47).
 */
export async function readGenerationInTx(
  tx: StorageTransaction,
): Promise<number> {
  const row = await tx.get<{ key: string; value?: unknown }>(
    'meta',
    GENERATION_META_KEY,
  );
  return typeof row?.value === 'number' ? row.value : 0;
}

/**
 * Records a recovery boundary inside the caller's transaction (the
 * transaction MUST include the 'meta' store). Bootstrap uses this so the
 * boundary, the replaced snapshot and the cursor commit together.
 */
export async function recordRecoveryBoundaryInTx(
  tx: StorageTransaction,
): Promise<void> {
  const row = await tx.get<{ key: string; value: unknown }>(
    'meta',
    SYNC_STATE_META_KEY,
  );
  const state = normalizeSyncState(row);
  state.recoveryBoundaries = [
    ...state.recoveryBoundaries,
    state.queueCounter + 1,
  ];
  await tx.put('meta', { key: SYNC_STATE_META_KEY, value: state });
}
