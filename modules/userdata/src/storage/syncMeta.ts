/**
 * Persisted meta record keys, shapes and parsers shared by `store.ts` and the
 * legacy IDB helpers. These are plain data definitions and do not depend on
 * any storage backend.
 */

import type { SyncState } from '../types.js';

/**
 * Last wipe_generation observed by this device (ADR-029): server state stored
 * device-local next to the cursor; the client sends it with every push/pull
 * and the server rejects a mismatch with FULL_RESYNC_REQUIRED. Missing == 0
 * (backward-compat convention: pre-generation accounts carry generation 0).
 */
export const GENERATION_META_KEY = 'syncGeneration';
export const CURSOR_META_KEY = 'syncCursor';
export const SYNC_STATE_META_KEY = 'syncState';
/**
 * Profile ids whose deletion (tombstone) or wipe marker (progressHistoryWiped)
 * this device OBSERVED via pull/bootstrap (spec rule 16: «если удаление
 * обнаружено ... op'и, созданные до удаления, автоматически не штампуются»).
 * Persistent: the knowledge outlives the tombstone row once a recovery
 * replaces it. Epoch-less progress/history ops of these profiles stay held
 * for the explicit keep/discard choice instead of being auto-stamped with a
 * restored epoch (CodeRabbit Major, PR #41).
 */
export const RECOVERY_OBSERVED_META_KEY = 'recoveryObservedProfiles';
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
export const PENDING_TOMBSTONE_CLEANUP_META_KEY = 'pendingTombstoneCleanup';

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

export function parseCandidates(
  value: unknown,
): Record<string, TombstoneCandidateIdentity> {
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

export function normalizeSyncState(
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
