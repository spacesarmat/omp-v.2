/**
 * Compatibility layer for legacy IndexedDB transaction helpers.
 *
 * These helpers serve callers that still own a raw IDBTransaction (profiles,
 * torrents, mediaLinks, reconcile, sync/pull) and continue in the same
 * transaction from request callbacks. Raw IndexedDB types and `objectStore`
 * calls stay in this file; `store.ts` re-exports the helpers so existing
 * imports keep working.
 */

import type { OutboxOp, SyncState } from '../types.js';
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
