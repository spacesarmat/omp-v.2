/**
 * Pull application and full resync (plan 3, task 3.2).
 *
 * Spec authority: docs/knowledge/06-Backend/User Data and Sync.md
 * («Контракт /v1/sync/*», правила 4, 6, 8, 12, 16).
 *
 * - Pull changes are applied IN ONE TRANSACTION together with the cursor
 *   update: a failed apply leaves neither rows nor cursor movement.
 * - Duplicate/already-applied seq (<= current cursor) is idempotent: the
 *   row is not re-written (rule 1/LWW; the cursor is the applied mark).
 * - `hasMore` pages are drained in order, each page resuming from
 *   nextCursor, until hasMore=false.
 * - Rule 16: tombstone cleanup candidates (per-profile recovery boundaries)
 *   persist with each page cursor and are confirmed by one extra pull from
 *   the terminal cursor before any outbox deletion (CodeRabbit
 *   Major+Minor, PR #41; spec rule 16 «подтверждающий pull»).
 * - Account binding: a pull run is bound to the account database active when
 *   it starts and is rejected with ACCOUNT_REBOUND before it writes if the
 *   store is re-bound to another account mid-flight (CodeRabbit Major
 *   security, PR #41).
 * - `full_resync_required` (rule 6, surfaced by the transport as a
 *   FULL_RESYNC_REQUIRED error) triggers POST /v1/sync/bootstrap: the
 *   snapshot replaces ALL local syncable data (EXCEPT the outbox, which
 *   keeps every pending op and re-pushes it - rule 12) and the cursor from
 *   the SAME transactional slice; device-local stores (torrentSources,
 *   torrserverSources, meta.activeProfileId) are never touched. Bootstrap
 *   also records a recovery boundary (rule 16): every op queued before the
 *   resync is pre-recovery for the stale-epoch reconciliation.
 * - Rule 8: rows with invalid infohash/profileId are dropped before apply
 *   (only the code is logged, never the data); an invalid row never blocks
 *   the cursor.
 */

import type { UserDataDatabase } from '../database.js';
import { compareDecimalStrings } from '../decimal.js';
import { UserDataError } from '../errors.js';
import {
  markProfilesRecoveryObservedInTx,
  mergePendingTombstoneCleanupInTx,
  readCursorInTx,
  readGenerationInTx,
  readSyncStateInTx,
  recordAppliedWipeEpochsInTx,
  recordRecoveryBoundaryInTx,
  setCursorInTx,
  setGenerationInTx,
  type TombstoneCandidateIdentity,
  type UserDataStore,
} from '../store.js';
import { ACTIVE_PROFILE_META_KEY } from '../profiles.js';
import {
  EXPORT_STORES,
  FAMILY_PROFILE_ID,
  type BootstrapResponse,
  type OutboxEntity,
  type PullChange,
  type PullResponse,
  type SyncApi,
} from '../types.js';
import { ENTITY_STORES } from './conflicts.js';

/** Default page size for one pull request. */
export const DEFAULT_PULL_LIMIT = 200;

/** Safety valve: bootstrap/pull pages beyond this are never requested. */
const MAX_PULL_ROUNDS = 10_000;
/** Bounded bootstrap retries while a concurrent consumer keeps superseding
 * the run's generation (Greptile P1, PR #48); the engine's next round retries. */
const MAX_BOOTSTRAP_ATTEMPTS = 3;

export interface PullPendingOptions {
  /** Page size per pull request; default DEFAULT_PULL_LIMIT. */
  limit?: number;
}

export interface PullOutcome {
  /** Pull requests performed (bootstrap round counts as one). */
  rounds: number;
  /** Changes written to local stores. */
  applied: number;
  /** Changes skipped because their seq was already applied (<= cursor). */
  skipped: number;
  /** Changes dropped by the rule-8 validation (invalid infohash/profileId). */
  invalidDropped: number;
  /** Final cursor after all rounds (never regresses). */
  cursor: number;
  /** True when a full bootstrap replaced the local syncable data. */
  resynced: boolean;
}

/**
 * True when the sync transport signalled rule 6 (cursor below retained_seq).
 * Accepts UserDataError and plain errors carrying the same code, so any
 * transport (fetch wrapper, WS layer) can raise it.
 */
export function isFullResyncRequired(err: unknown): boolean {
  if (err instanceof UserDataError) {
    return err.code === 'FULL_RESYNC_REQUIRED';
  }
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === 'FULL_RESYNC_REQUIRED'
  );
}

/** Entities whose rows must carry a non-empty profileId (rule 8). */
const PROFILE_SCOPED_PULL_ENTITIES: ReadonlySet<OutboxEntity> = new Set<OutboxEntity>([
  'progress',
  'history',
  'watchlist',
  'favorites',
  'ratings',
  'prefs',
  'profile',
]);

/** Entities whose rows must carry a non-empty infohash (rule 8). */
const TORRENT_PULL_ENTITIES: ReadonlySet<OutboxEntity> = new Set<OutboxEntity>([
  'torrent',
  'torrentMediaLinks',
]);

/**
 * Rule 8 client-side validation: a pull row with an invalid infohash or
 * profileId is dropped before it is applied. Only validity is checked -
 * the row data itself is never logged or kept.
 */
function isPullChangeValid(change: PullChange): boolean {
  if (!(change.entity in ENTITY_STORES)) {
    return false; // unknown entity: cannot be applied, drop (code logged by caller)
  }
  if (TORRENT_PULL_ENTITIES.has(change.entity)) {
    const infohash = change.fields['infohash'];
    return typeof infohash === 'string' && infohash.trim() !== '';
  }
  if (PROFILE_SCOPED_PULL_ENTITIES.has(change.entity)) {
    const profileId = change.fields['profileId'];
    return typeof profileId === 'string' && profileId.trim() !== '';
  }
  // lists/listItems: no direct profileId/infohash field to validate.
  return true;
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
    tx.onerror = () => reject(tx.error ?? new Error('transaction error'));
  });
}

/** The profileId of a profile change (fields first, entityKey as fallback). */
function profileIdOf(change: PullChange): string | undefined {
  const fromFields = change.fields['profileId'];
  if (typeof fromFields === 'string' && fromFields !== '') {
    return fromFields;
  }
  return change.entityKey !== '' ? change.entityKey : undefined;
}

/**
 * Profile ids whose local progress/history must be PHYSICALLY deleted (rule
 * 16 cascade / task 3.5): a profile tombstone whose data the server purged
 * (append-only logs get no tombstones - privacy), so no revision reaches the
 * client. A later change on the same page that revives the profile cancels
 * the wipe. The virtual family profile is never stored and never wiped.
 */
function collectProfileWipes(valid: readonly PullChange[]): Set<string> {
  const wipe = new Set<string>();
  for (let i = 0; i < valid.length; i += 1) {
    const change = valid[i]!;
    if (change.entity !== 'profile' || change.deleted !== true) {
      continue;
    }
    const profileId = profileIdOf(change);
    if (profileId === undefined || profileId === FAMILY_PROFILE_ID) {
      continue;
    }
    const revivedLater = valid
      .slice(i + 1)
      .some(
        (later) =>
          later.entity === 'profile' &&
          later.deleted !== true &&
          profileIdOf(later) === profileId,
      );
    if (!revivedLater) {
      wipe.add(profileId);
    }
  }
  return wipe;
}

interface WipeTargets {
  progressKeys: IDBValidKey[];
  historyKeys: IDBValidKey[];
  activeProfileId: string | undefined;
}

/**
 * Wipe-epoch ordering for the wipe-marker flow (plan: `appliedWipeEpochs`).
 * Server epochs are counters serialized as decimal strings: decimal values
 * compare NUMERICALLY as strings (CodeRabbit Minor, PR #41 round 9 - Number
 * loses precision above 2^53, which could skip a newer wipe or keep a stale
 * row while recording the wipe as applied); for a non-numeric (opaque) epoch
 * any DIFFERENT value counts as newer - each distinct epoch applies once, the
 * same epoch never re-applies (CodeRabbit Major, PR #41 round 8).
 */
function decimalEpoch(value: string): string | undefined {
  return /^\d+$/.test(value) ? value : undefined;
}

function isNewerWipeEpoch(epoch: string, applied: string | undefined): boolean {
  if (applied === undefined) {
    return true;
  }
  const e = decimalEpoch(epoch);
  const a = decimalEpoch(applied);
  if (e !== undefined && a !== undefined) {
    return compareDecimalStrings(e, a) > 0;
  }
  return epoch !== applied;
}

/**
 * True when a local progress/history row's epoch is strictly OLDER than the
 * wipe epoch (the row is stale pre-deletion activity and must be removed; the
 * plan keeps rows with epoch >= E, including rows pulled during the deferral
 * window). Epoch-less rows are KEPT: they get stamped before the wipe applies
 * (plan), and an unparseable epoch is never a reason to delete on a guess.
 * Decimal epochs compare as decimal strings (round-9 precision fix).
 */
function isStaleRowEpoch(rowEpoch: unknown, wipeEpoch: string): boolean {
  if (typeof rowEpoch !== 'string' || rowEpoch === '') {
    return false;
  }
  const r = decimalEpoch(rowEpoch);
  const e = decimalEpoch(wipeEpoch);
  if (r !== undefined && e !== undefined) {
    return compareDecimalStrings(r, e) < 0;
  }
  return false;
}

/**
 * Collects the primary keys of the profile's STALE rows (epoch < wipe epoch)
 * with ONE cursor over the `byProfile` index, inside the caller's transaction;
 * `onDone` fires from the cursor's terminal request so the transaction stays
 * alive (chain further requests from there; an errored request aborts loudly).
 */
function collectStaleActivityKeys(
  tx: IDBTransaction,
  storeName: 'progress' | 'history',
  profileId: string,
  wipeEpoch: string,
  keys: IDBValidKey[],
  onDone: () => void,
): void {
  const request = tx.objectStore(storeName).index('byProfile').openCursor(profileId);
  request.onsuccess = () => {
    const cursor = request.result;
    if (cursor === null) {
      onDone();
      return;
    }
    if (isStaleRowEpoch((cursor.value as { dataEpoch?: unknown }).dataEpoch, wipeEpoch)) {
      // Index cursors expose the RECORD key via primaryKey (cursor.key is the
      // index key value - profileId - and is NOT a valid delete key).
      keys.push(cursor.primaryKey);
    }
    cursor.continue();
  };
}

/**
 * Account binding guard (CodeRabbit Major security, PR #41 round 8): the pull
 * run captured the account database active at start; if the store was
 * re-bound to another account (or closed) while a request was in flight, the
 * run is stale and MUST be rejected before it writes - otherwise account A's
 * changes would land in account B's database. The same-account cursor guard
 * (readCursorInTx inside the page transaction) still handles concurrent work
 * on one account.
 */
function assertRunBound(store: UserDataStore, boundDatabase: UserDataDatabase): void {
  let current: UserDataDatabase | undefined;
  try {
    current = store.database;
  } catch {
    current = undefined; // store closed/uninitialized: the run is stale
  }
  if (current !== boundDatabase) {
    throw new UserDataError(
      'ACCOUNT_REBOUND',
      'the account database was re-bound while the pull run was in flight; the stale run is rejected before it writes',
    );
  }
}

/**
 * Preservation merge for ONE delivered torrent row (putTorrentRevision and
 * the bootstrap replacement share it). ADR-019 amendment:
 * - `conflictingMetadata` is CLIENT-ONLY (the server never stores it): a
 *   local snapshot survives unless the delivered row carries one.
 * - the `metadataConflict` marker survives a delivered flag=false ONLY
 *   while the confirmation is still pending locally - proven by the
 *   conflictingMetadata snapshot. The server now STORES the flag (the
 *   TORRENT_METADATA_MISMATCH raise persists it), so a delivered flag=false
 *   AFTER a resolved ack MUST clear the marker; the snapshot is what keeps
 *   a locally pending marker alive for the local-only upsert-conflict path
 *   (the server never saw that divergence - CodeRabbit Minor, PR #41).
 * - `conflictOrigin` (CodeRabbit Minor, PR #52) always accompanies the
 *   marker: a DELIVERED flag is server-raised ('server'); a marker that
 *   survives ONLY through the local-pending rule keeps its existing origin
 *   (usually 'local' - a legacy row without one defaults to 'local', the
 *   rule's documented purpose). The server never sends a conflictOrigin,
 *   so a row without the flag ends with none.
 */
function preservedTorrentRow(
  row: Record<string, unknown>,
  existing:
    | { metadataConflict?: unknown; conflictingMetadata?: unknown; conflictOrigin?: unknown }
    | undefined,
): Record<string, unknown> {
  const preserved: Record<string, unknown> = { ...row };
  if (existing?.conflictingMetadata !== undefined && row['conflictingMetadata'] === undefined) {
    preserved['conflictingMetadata'] = existing['conflictingMetadata'];
  }
  if (
    existing?.metadataConflict === true &&
    existing['conflictingMetadata'] !== undefined &&
    row['metadataConflict'] !== true
  ) {
    preserved['metadataConflict'] = true;
  }
  if (preserved['metadataConflict'] === true) {
    preserved['conflictOrigin'] =
      row['metadataConflict'] === true ? 'server' : (existing?.conflictOrigin ?? 'local');
  } else {
    delete preserved['conflictOrigin'];
  }
  return preserved;
}

/**
 * Puts a server torrent revision while PRESERVING a locally pending
 * conflict state (CodeRabbit Minor, PR #41; ADR-019 amendment - see
 * preservedTorrentRow). The get->put runs in the SAME transaction as the
 * rest of the page apply, so the merge is atomic with the cursor update. An
 * errored get aborts the transaction loudly (the unhandled request error
 * propagates to the transaction).
 */
function putTorrentRevision(tx: IDBTransaction, row: Record<string, unknown>): void {
  const os = tx.objectStore('torrents');
  const request = os.get(row['infohash'] as IDBValidKey);
  request.onsuccess = () => {
    const existing = request.result as
      | {
          metadataConflict?: unknown;
          conflictingMetadata?: unknown;
          conflictOrigin?: unknown;
        }
      | undefined;
    os.put(preservedTorrentRow(row, existing));
  };
}

/** Options for one page apply (rule-16 pending cleanup candidate). */
export interface ApplyPullPageOptions {
  /**
   * Queue counter at the START of the running pull: the recovery boundary
   * assigned to profiles whose tombstone this page delivers for the first
   * time (plan: `recoveryBoundaries[profileId]` is fixed at tombstone
   * delivery). Persisted atomically with the page cursor; an existing stored
   * boundary is never replaced (CodeRabbit Major+Minor, PR #41 rounds 7-8).
   */
  boundaryCounter?: number;
  /**
   * Server wipe_generation carried by the pull response (ADR-029). Persisted
   * atomically with the page cursor (tolerant read: missing == 0).
   */
  generation?: number;
  /**
   * The wipe generation this run SENT with the pull (ADR-029; Greptile P1 +
   * CodeRabbit Major, PR #48): the page is valid only for the generation it
   * was requested under. applyPullPage re-reads the stored generation inside
   * the write transaction FIRST; a mismatch (a wipe committed by another sync
   * consumer while the request was in flight) SUPERSEDES the page - it is
   * rejected untouched and reported via `superseded`, so the caller restarts
   * the drain under the fresh generation instead of rolling the recovery
   * back. Ordinary same-generation pages apply exactly as before.
   */
  requestGeneration: number;
}

/** Stale rows + wipe epoch for one profile's wipe-marker wipe (applyPullPage). */
interface MarkerWipe {
  profileId: string;
  epoch: string;
  progressKeys: IDBValidKey[];
  historyKeys: IDBValidKey[];
}

/**
 * Applies one pull page atomically: every valid, not-yet-applied change is
 * written and the cursor advances to max(current, nextCursor) in ONE
 * transaction. Returns the per-round counters.
 *
 * Task 3.5 additions:
 * - torrent/torrentMediaLinks/watchlist rows are stamped with the server `seq`
 *   so a later revive op can bind baseSeq to the OBSERVED tombstone seq
 *   (rule 11; revivals never rebase);
 * - torrent rows keep a locally pending conflict state (metadataConflict
 *   marker + the client-only conflictingMetadata snapshot) while the
 *   confirmation is still pending (putTorrentRevision / preservedTorrentRow;
 *   CodeRabbit Minor, PR #41; ADR-019 amendment);
 * - a profile tombstone triggers the rule-16 local cascade: the profile's
 *   progress/history rows are PHYSICALLY deleted (the server purged them -
 *   privacy) and activeProfileId is cleared when it points at the deleted
 *   profile. Cancelled if a later change on the same page revives it.
 * - a profile delivered ALIVE with `progressHistoryWiped` gets the
 *   wipe-marker flow: its stale pre-deletion rows (epoch < the delivered
 *   dataEpoch) are removed once per epoch, keeping current-epoch rows and
 *   unresolved outbox ops (CodeRabbit Major, PR #41 round 8; plan line 195).
 * - cleanup candidates use the FINAL revision per profile (a page can carry
 *   delete -> revive -> delete; only the last revision decides candidacy -
 *   CodeRabbit Minor, PR #41 round 8). `deletedProfiles`/`revivedProfiles`
 *   list them; pullPending confirms candidates after full pagination and a
 *   confirming pull, then runs the rule-16 outbox cleanup.
 *
 * Atomic cursor guard (CodeRabbit Major, PR #41): the committed cursor is
 * read INSIDE the write transaction (readCursorInTx) and the page is filtered
 * and its new cursor computed from that value before any row change - a
 * bootstrap committing between a pre-transaction read and this transaction
 * can no longer be overwritten by older rows with a regressed cursor. All
 * target reads run in the SAME transaction (chained from the cursor read;
 * every request is issued synchronously, so no await gap can auto-commit
 * the transaction mid-apply).
 */
async function applyPullPage(
  store: UserDataStore,
  changes: readonly PullChange[],
  nextCursor: number,
  options: ApplyPullPageOptions,
): Promise<{
  applied: number;
  skipped: number;
  invalidDropped: number;
  cursor: number;
  deletedProfiles: Array<{ profileId: string; tombstoneSeq: number }>;
  revivedProfiles: string[];
  /** True when the stored generation moved past `requestGeneration` mid-flight
   * (Greptile P1, PR #48): the page was rejected untouched, nothing applied. */
  superseded: boolean;
  /** The stored generation read by the SAME transaction that produced this
   * result (Greptile P1, PR #48 round 2): the restart cursor and generation
   * form ONE transaction snapshot - the caller must pair them, never re-read
   * the generation separately (a later read could pair this transaction's
   * stale cursor with a newer generation and skip changes). */
  storedGeneration: number;
}> {
  // Store superset: every entity store a change could touch (computed from the
  // UNFILTERED changes - filtering happens inside the transaction), plus
  // progress/history when a profile tombstone or wipe marker can trigger the
  // rule-16 cascade/wipe.
  const storeNames = new Set<string>(['meta']);
  for (const change of changes) {
    if (change.entity in ENTITY_STORES) {
      storeNames.add(ENTITY_STORES[change.entity]!);
    }
    if (
      change.entity === 'profile' &&
      (change.deleted === true || change.fields['progressHistoryWiped'] === true)
    ) {
      storeNames.add('progress');
      storeNames.add('history');
    }
  }
  const tx = store.database.db.transaction([...storeNames], 'readwrite');

  let applied = 0;
  let skipped = 0;
  let invalidDropped = 0;
  let cursor = 0;
  let superseded = false;
  let observedGeneration = 0;
  const deletedProfiles: Array<{ profileId: string; tombstoneSeq: number }> = [];
  const revivedProfiles: string[] = [];

  const pageFrom = (cursorBefore: number): void => {
    const fresh = changes.filter((change) => change.seq > cursorBefore);
    skipped = changes.length - fresh.length;

    const valid: PullChange[] = [];
    for (const change of fresh) {
      if (isPullChangeValid(change)) {
        valid.push(change);
      } else {
        invalidDropped += 1;
      }
    }

    const profileWipe = collectProfileWipes(valid);
    // Rule-16 observation: a profile tombstone or wipe marker (progressHistoryWiped)
    // delivered by this page marks the profile recovery-observed EVEN IF a later
    // change on the same page revives it - the device observed the deletion, so
    // pre-deletion epoch-less ops stay held for the explicit keep/discard choice
    // instead of being auto-stamped with a restored epoch (CodeRabbit Major,
    // PR #41; spec: «если удаление обнаружено ... автоматически не штампуются»).
    //
    // Cleanup candidacy uses the FINAL revision per profile (CodeRabbit Minor,
    // PR #41 round 8): one page can carry delete -> revive -> delete for the
    // same profile, and only its last revision decides candidacy - the cursor
    // advances past the final tombstone, so a later empty pull cannot recover
    // a candidate lost to an intermediate revision. Observation still marks
    // EVERY tombstone/wipe marker delivered on the page.
    const recoveryObserved = new Set<string>();
    const finalStates = new Map<string, { deleted: boolean; seq: number }>();
    const markerEpochs = new Map<string, string>(); // last alive revision with the marker
    for (const change of valid) {
      if (change.entity !== 'profile') {
        continue;
      }
      const profileId = profileIdOf(change);
      if (profileId === undefined || profileId === FAMILY_PROFILE_ID) {
        continue;
      }
      finalStates.set(profileId, { deleted: change.deleted === true, seq: change.seq });
      if (change.deleted === true || change.fields['progressHistoryWiped'] === true) {
        recoveryObserved.add(profileId);
      }
      if (change.deleted !== true && change.fields['progressHistoryWiped'] === true) {
        const epoch = change.fields['dataEpoch'];
        if (typeof epoch === 'string' && epoch !== '') {
          markerEpochs.set(profileId, epoch);
        }
      }
    }
    // Wipe-marker flow (CodeRabbit Major, PR #41 round 8): a profile delivered
    // ALIVE with progressHistoryWiped gets the local activity wipe even when no
    // tombstone arrives - otherwise cached pre-deletion history would keep
    // showing in listHistory. Only final-alive profiles get it; a final
    // tombstone already gets the full cascade.
    const markerWipes = new Map<string, string>();
    for (const [profileId, epoch] of markerEpochs) {
      if (finalStates.get(profileId)?.deleted === false) {
        markerWipes.set(profileId, epoch);
      }
    }
    for (const [profileId, state] of finalStates) {
      if (state.deleted) {
        deletedProfiles.push({ profileId, tombstoneSeq: state.seq });
      } else {
        revivedProfiles.push(profileId);
      }
    }

    /** Writes every valid row, the wipe cascade, the marker wipes, the
     * observation markers, the pending cleanup candidate and the cursor - all
     * in this transaction. */
    const applyAll = (
      tombstone: WipeTargets | undefined,
      markers: readonly MarkerWipe[],
    ): void => {
      let maxSeq = cursorBefore;
      for (const change of valid) {
        const storeName = ENTITY_STORES[change.entity]!;
        // No explicit key: the store derives it from the row's keyPath (IDB
        // forbids explicit keys on keyPath stores). change.fields is the full
        // server revision, so the keyPath components are present; a malformed
        // row aborts the whole transaction loudly (atomic apply). Torrent,
        // torrentMediaLinks and watchlist rows additionally carry the server
        // seq (revival binding, rule 11).
        const fields =
          change.entity === 'torrent' ||
          change.entity === 'torrentMediaLinks' ||
          change.entity === 'watchlist'
            ? { ...change.fields, seq: change.seq }
            : change.fields;
        if (change.entity === 'torrent') {
          putTorrentRevision(tx, fields);
        } else {
          tx.objectStore(storeName).put(fields);
        }
        if (change.seq > maxSeq) {
          maxSeq = change.seq;
        }
      }
      // Rule-16 local cascade: delete the collected progress/history rows and
      // clear activeProfileId when it points at a deleted profile.
      if (tombstone !== undefined) {
        const progressOs = tx.objectStore('progress');
        for (const key of tombstone.progressKeys) {
          progressOs.delete(key);
        }
        const historyOs = tx.objectStore('history');
        for (const key of tombstone.historyKeys) {
          historyOs.delete(key);
        }
        if (tombstone.activeProfileId !== undefined && profileWipe.has(tombstone.activeProfileId)) {
          tx.objectStore('meta').delete(ACTIVE_PROFILE_META_KEY);
        }
      }
      // Wipe-marker flow (CodeRabbit Major, PR #41 round 8): remove the stale
      // pre-deletion rows and record the applied epochs so each wipe epoch
      // applies exactly once. Unresolved outbox ops are NOT touched - they go
      // through the explicit keep/discard flow (spec rule 16). ALL epochs are
      // recorded in ONE read-modify-write (CodeRabbit Minor, PR #41 round 9):
      // per-profile calls would race and the last put would drop the earlier
      // profiles' epochs.
      const wipeEpochEntries: Array<{ profileId: string; epoch: string }> = [];
      for (const marker of markers) {
        for (const key of marker.progressKeys) {
          tx.objectStore('progress').delete(key);
        }
        for (const key of marker.historyKeys) {
          tx.objectStore('history').delete(key);
        }
        wipeEpochEntries.push({ profileId: marker.profileId, epoch: marker.epoch });
      }
      recordAppliedWipeEpochsInTx(tx, wipeEpochEntries);
      if (recoveryObserved.size > 0) {
        markProfilesRecoveryObservedInTx(tx, [...recoveryObserved]);
      }
      // Persist the rule-16 pending cleanup candidates atomically with the
      // page cursor (CodeRabbit Minor, PR #41): the same tombstone seq keeps
      // its stored boundary (round 8 Major - an overlapping run must not
      // widen it); a NEW seq is a new tombstone and replaces the identity
      // (round 9 follow-up - boundary alone is not unique).
      mergePendingTombstoneCleanupInTx(
        tx,
        deletedProfiles,
        revivedProfiles,
        options.boundaryCounter,
      );
      cursor = Math.max(cursorBefore, nextCursor, maxSeq);
      setCursorInTx(tx, cursor);
      // Wipe generation (ADR-029) commits in the SAME transaction as the
      // cursor: an interrupted apply can never pair the new generation with
      // the old rows. Tolerant read: a response without generation (pre-
      // generation backend) normalizes to 0.
      setGenerationInTx(tx, options.generation ?? 0);
      applied = valid.length;
    };

    // Read tasks chained INSIDE the transaction (CodeRabbit Major, PR #41):
    // tombstone cascade targets, then the wipe-marker stale rows (epoch gate
    // first). Every request is issued synchronously from the previous
    // callback; an errored request aborts the transaction loudly.
    const markers: MarkerWipe[] = [];
    let tombstoneTargets: WipeTargets | undefined;

    const runMarkerReads = (): void => {
      if (markerWipes.size === 0) {
        applyAll(tombstoneTargets, markers);
        return;
      }
      readSyncStateInTx(tx, (state) => {
        const gated: Array<{ profileId: string; epoch: string }> = [];
        for (const [profileId, epoch] of markerWipes) {
          if (isNewerWipeEpoch(epoch, state.appliedWipeEpochs[profileId])) {
            gated.push({ profileId, epoch });
          }
        }
        if (gated.length === 0) {
          applyAll(tombstoneTargets, markers); // every epoch already applied
          return;
        }
        let remaining = gated.length;
        const onProfileDone = (): void => {
          remaining -= 1;
          if (remaining === 0) {
            applyAll(tombstoneTargets, markers);
          }
        };
        for (const { profileId, epoch } of gated) {
          const progressKeys: IDBValidKey[] = [];
          const historyKeys: IDBValidKey[] = [];
          markers.push({ profileId, epoch, progressKeys, historyKeys });
          collectStaleActivityKeys(tx, 'progress', profileId, epoch, progressKeys, () => {
            collectStaleActivityKeys(tx, 'history', profileId, epoch, historyKeys, onProfileDone);
          });
        }
      });
    };

    if (profileWipe.size === 0) {
      runMarkerReads();
      return;
    }

    // Wipe-target reads INSIDE the same transaction (CodeRabbit Major, PR #41):
    // both progress and history index profileId (`byProfile`), so
    // getAllKeys(profileId) yields exactly the keys to delete. All requests are
    // issued synchronously from the cursor-read callback; an errored request
    // aborts the transaction loudly.
    const progressKeys: IDBValidKey[] = [];
    const historyKeys: IDBValidKey[] = [];
    let activeProfileId: string | undefined;
    let remaining = profileWipe.size * 2 + 1;
    const doneOne = (): void => {
      remaining -= 1;
      if (remaining === 0) {
        tombstoneTargets = { progressKeys, historyKeys, activeProfileId };
        runMarkerReads();
      }
    };
    for (const profileId of profileWipe) {
      const pReq = tx.objectStore('progress').index('byProfile').getAllKeys(profileId);
      pReq.onsuccess = () => {
        progressKeys.push(...(pReq.result as IDBValidKey[]));
        doneOne();
      };
      const hReq = tx.objectStore('history').index('byProfile').getAllKeys(profileId);
      hReq.onsuccess = () => {
        historyKeys.push(...(hReq.result as IDBValidKey[]));
        doneOne();
      };
    }
    const mReq = tx.objectStore('meta').get(ACTIVE_PROFILE_META_KEY);
    mReq.onsuccess = () => {
      const row = mReq.result as { key: string; value?: unknown } | undefined;
      activeProfileId = typeof row?.value === 'string' ? row.value : undefined;
      doneOne();
    };
  };

  // Generation binding (Greptile P1 + CodeRabbit Major, PR #48): the stored
  // generation is re-read INSIDE the write transaction first - the page is
  // only valid for the generation the run sent. A wipe committed by another
  // sync consumer while the pull was in flight supersedes the page: it is
  // rejected untouched (the transaction commits with reads only - no rows,
  // no cursor/generation writes); the transaction's (cursor, generation) pair
  // is returned so the caller restarts under ONE snapshot (Greptile P1 round
  // 2). Ordinary same-generation pages apply exactly as before.
  readGenerationInTx(tx, (storedGeneration) => {
    observedGeneration = storedGeneration;
    if (storedGeneration !== options.requestGeneration) {
      superseded = true;
      readCursorInTx(tx, (currentCursor) => {
        cursor = currentCursor; // unchanged: report the stored cursor
      });
      return;
    }
    readCursorInTx(tx, pageFrom);
  });
  await done(tx);

  return {
    applied,
    skipped,
    invalidDropped,
    cursor,
    deletedProfiles,
    revivedProfiles,
    superseded,
    storedGeneration: observedGeneration,
  };
}

/**
 * Applies a bootstrap snapshot atomically: the snapshot rows REPLACE every
 * syncable store (stores missing from the snapshot are cleared), the cursor
 * and a recovery boundary commit in the SAME transaction (spec: bootstrap
 * applies snapshot and cursor atomically; rule 16 recovery point).
 * The outbox is NOT touched (rule 12: bootstrap never acks ops) EXCEPT in the
 * wipe branch below, and device-local stores/meta keys are never cleared.
 *
 * A locally pending metadataConflict marker SURVIVES the replacement
 * (CodeRabbit Minor, PR #41): the server never stores the flag, so the
 * snapshot cannot carry it; the current torrents are read inside the same
 * transaction first and the marker is re-applied to the matching snapshot
 * row. A torrent absent from the snapshot is cleared like everything else
 * (no row left to confirm).
 *
 * Stale-snapshot guard (CodeRabbit Major, PR #41): the committed cursor is
 * read INSIDE the replacement transaction and compared with the snapshot's
 * cursor. A snapshot older than the committed cursor is stale - another sync
 * consumer already committed newer pages - and replacing the rows with it
 * would pair old rows with the newer cursor, so the next pull would skip the
 * newer revisions (including deletions). A stale snapshot is REJECTED
 * untouched (the transaction commits with reads only) and the caller keeps
 * the current cursor; the device re-pulls from it.
 *
 * Wipe branch (ADR-029): when the response generation DIFFERS from the
 * stored one, the snapshot is a POST-WIPE recovery and the stale guard does
 * NOT apply - the server wiped the account (privacy), so its cursor (the
 * post-wipe last_seq, typically 0) is LOWER than the local one and the
 * guard would reject the legitimate recovery forever (CodeRabbit Major,
 * PR #47). The wipe branch RESETS the cursor to response.cursor and CLEARS
 * the pending outbox (owner decision 2026-12-16: stale offline edits must
 * not resurrect data the user deleted - a rule-12 exception for this branch
 * only). The generation commits atomically with the snapshot, cursor and
 * outbox clear in ONE transaction.
 *
 * Generation binding (Greptile P1 + CodeRabbit Major, PR #48):
 * `requestGeneration` is the stored generation this recovery run started
 * under. The transaction re-reads the stored generation FIRST: a mismatch
 * means another consumer already moved the account on, and THIS response is
 * superseded - it is rejected untouched (no replacement, no outbox clear)
 * and the caller retries under the fresh generation. Genuine generation
 * changes within one uncontended run - wipe AND server-backup restore -
 * still take the wipe branch.
 *
 * Returns the applied flag AND the cursor committed INSIDE the transaction
 * (CodeRabbit Minor, PR #41 round 9): re-resolving the store's cursor after
 * the transaction could pair this run's flag with ANOTHER account's cursor if
 * the store re-binds mid-flight (or reject with INVALID_INPUT); the caller
 * re-checks the account binding before publishing the result.
 */
async function applyBootstrap(
  store: UserDataStore,
  response: BootstrapResponse,
  requestGeneration: number,
): Promise<{ applied: boolean; cursor: number; superseded: boolean }> {
  // 'outbox' is in the scope so the wipe branch can clear it in THIS
  // transaction (a concurrent enqueue serializes on the shared stores).
  const stores = [...EXPORT_STORES, 'meta', 'outbox'];
  const tx = store.database.db.transaction(stores, 'readwrite');
  let applied = false;
  let appliedCursor = 0;
  let superseded = false;

  // The cursor and generation reads run first, inside the transaction; every
  // later request is issued from the previous success callback, so the
  // transaction stays alive until done(tx) resolves; an errored read aborts
  // the transaction loudly (nothing is replaced).
  readCursorInTx(tx, (cursorBefore) => {
    readGenerationInTx(tx, (generationBefore) => {
      // Generation binding (Greptile P1 + CodeRabbit Major, PR #48): this
      // recovery run started under `requestGeneration`. If the STORED
      // generation changed in the meantime, another consumer already moved
      // the account on (a newer wipe or a restore) and THIS response is
      // superseded: reject it untouched (the transaction commits with reads
      // only - no replacement, no outbox clear) and let the caller retry
      // under the fresh generation. Without the binding, a delayed PRE-wipe
      // snapshot takes the wipe branch (the stored generation differs),
      // bypasses the stale-cursor guard, replaces the recovered rows and
      // CLEARS the post-wipe outbox. Genuine generation changes within one
      // uncontended run - wipe AND server-backup restore - still apply:
      // stored === requestGeneration and the wipe branch below accepts ANY
      // response generation.
      if (generationBefore !== requestGeneration) {
        superseded = true;
        appliedCursor = cursorBefore;
        return;
      }
      const responseGeneration = response.generation ?? 0;
      // A DIFFERENT generation is a wipe (ADR-029): the stale-snapshot guard
      // does not apply - the post-wipe snapshot legitimately carries a lower
      // cursor. An EQUAL generation keeps the guard and the max() cursor.
      const wipe = responseGeneration !== generationBefore;
      if (!wipe && response.cursor < cursorBefore) {
        appliedCursor = cursorBefore; // stale: the cursor is unchanged
        return; // stale snapshot: no further requests -> tx commits empty
      }
      // Read the current torrents FIRST (same transaction), then clear + write
      // the snapshot + cursor in the request's onsuccess.
      const existingRequest = tx.objectStore('torrents').getAll();
      existingRequest.onsuccess = () => {
        // Pending conflict state to preserve across the replacement
        // (preservedTorrentRow; ADR-019 amendment): rows carrying the
        // marker and/or the client-only conflictingMetadata snapshot.
        const pending = new Map<string, Record<string, unknown>>();
        for (const row of existingRequest.result as Array<Record<string, unknown>>) {
          if (
            typeof row['infohash'] === 'string' &&
            (row['metadataConflict'] === true || row['conflictingMetadata'] !== undefined)
          ) {
            pending.set(row['infohash'], row);
          }
        }
        // Replacement: clear every syncable store, then write the snapshot.
        for (const name of EXPORT_STORES) {
          tx.objectStore(name).clear();
        }
        for (const [name, rows] of Object.entries(response.snapshot)) {
          if (!EXPORT_STORES.includes(name)) {
            continue; // unknown store: schema drift, skip (never fail sync over it)
          }
          const os = tx.objectStore(name);
          for (const row of rows) {
            os.put(
              name === 'torrents' && typeof row['infohash'] === 'string'
                ? preservedTorrentRow(row, pending.get(row['infohash']))
                : row,
            );
          }
        }
        if (wipe) {
          // Owner decision 2026-12-16 (ADR-029): a wipe bootstrap CLEARS the
          // pending outbox - stale offline edits written before the wipe must
          // not resurrect data the user deleted (rule-12 exception, this
          // branch only). Ops enqueued AFTER this commit survive (the clear
          // is deterministic for everything in the outbox at tx start).
          tx.objectStore('outbox').clear();
        }
        // Wipe branch: the cursor RESETS to response.cursor (the post-wipe
        // last_seq is the only truth after a wipe). Equal generation: the
        // existing max() semantics keep the newer local cursor.
        const cursor = wipe ? response.cursor : Math.max(cursorBefore, response.cursor);
        // Rule-16 observation: tombstone / wipe-marker rows inside the snapshot
        // mark the profile recovery-observed (the deletion was observed by this
        // device): pre-deletion epoch-less ops stay held for explicit resolution.
        const observed = new Set<string>();
        const snapshotProfiles = response.snapshot['profiles'];
        if (Array.isArray(snapshotProfiles)) {
          for (const row of snapshotProfiles) {
            const profileId = row['profileId'];
            if (typeof profileId !== 'string' || profileId === '' || profileId === FAMILY_PROFILE_ID) {
              continue;
            }
            if (row['deleted'] === true || row['progressHistoryWiped'] === true) {
              observed.add(profileId);
            }
          }
        }
        markProfilesRecoveryObservedInTx(tx, [...observed]);
        setCursorInTx(tx, cursor);
        // The generation commits atomically with the rows/cursor it belongs
        // to (ADR-029): an interrupted apply can never leave the generation
        // of an unapplied snapshot behind.
        setGenerationInTx(tx, responseGeneration);
        recordRecoveryBoundaryInTx(tx);
        applied = true;
        appliedCursor = cursor;
      };
    });
  });
  await done(tx);
  return { applied, cursor: appliedCursor, superseded };
}

/**
 * Drains the pull feed: one pull per round, resuming from nextCursor while
 * hasMore. On a FULL_RESYNC_REQUIRED signal (rule 6) it performs a bootstrap
 * (bounded retries while a concurrent consumer supersedes the generation)
 * and stops; other transport errors propagate unchanged (a lost pull must
 * never look like an empty one). A page or bootstrap SUPERSEDED by a
 * concurrent generation change (Greptile P1 + CodeRabbit Major, PR #48) is
 * rejected untouched and the drain restarts under the fresh generation.
 *
 * Rule-16 tombstone cleanup (CodeRabbit Major+Minor, PR #41 rounds 7-9):
 * - per-profile recovery boundaries are persisted atomically with each page
 *   cursor, so a transport failure between pages cannot lose them; a retry
 *   resumes with the persisted boundaries and assigns newly observed
 *   profiles its own run-start counter;
 * - the first terminal response does NOT authorize deletion: a revival
 *   committed after the server read the tombstone response has a higher seq
 *   and is not in it, so a CONFIRMING pull runs from the terminal cursor;
 *   revivals delivered anywhere cancel the candidate (the page transaction
 *   already acknowledges it);
 * - a confirmation pass confirms ONLY the tombstones that were pending when
 *   the pass BEGAN (CodeRabbit Major + follow-up, PR #41 round 9): the pass
 *   snapshot is taken ONCE when confirming flips, so a tombstone first
 *   delivered on ANY page of the confirming pull (hasMore=true included) stays
 *   pending with its original boundary until a subsequent pass confirms it -
 *   rule 16 needs a follow-up read for every tombstone;
 * - only then are the still-deleted profiles' progress/history ops queued at
 *   or below THEIR OWN boundary removed, and each candidate is acknowledged
 *   identity-verified (boundary AND tombstone seq, CodeRabbit follow-up round 9)
 *   IN THE SAME TRANSACTION as its cleanup, checked BEFORE any op deletion - a
 *   bulk or boundary-only acknowledgement could remove a NEWER candidate
 *   committed by another overlapping run in between (two tombstones of one
 *   profile can share a boundary when no op was enqueued between them).
 *
 * Account binding (CodeRabbit Major security, PR #41 rounds 8-9): the run is
 * bound to the account database active at start and EVERY await-to-write gap
 * re-asserts the binding (page apply, bootstrap apply AND result publish,
 * every cleanup/acknowledgement write), so a mid-flight re-init to another
 * account rejects the stale run (ACCOUNT_REBOUND) instead of writing account
 * A's changes into account B's database.
 */
export async function pullPending(
  api: SyncApi,
  store: UserDataStore,
  options: PullPendingOptions = {},
): Promise<PullOutcome> {
  const limit = options.limit ?? DEFAULT_PULL_LIMIT;
  const boundDatabase = store.database;
  // Rule-16 per-profile cleanup candidates (plan: `recoveryBoundaries[profileId]`):
  // each candidate carries {boundary, tombstoneSeq}. The boundary is the queue
  // counter at the START of the run that FIRST delivered the profile's tombstone
  // (op cleanup cutoff; the same tombstone re-delivered never replaces it -
  // CodeRabbit Major, PR #41 round 8); the tombstone seq is the candidate's
  // identity - two tombstones of one profile can share a boundary when no op
  // was enqueued between them, and a run acknowledges ONLY the identity it
  // processed (CodeRabbit follow-up, PR #41 round 9). Progress/history ops of
  // confirmed-deleted profiles are removed only when queued at or below the
  // profile's OWN boundary; ops written after it stay for the explicit
  // keep/discard choice (spec: «op'и, записанные после начала первого pull
  // ... очисткой не удаляются»).
  const queueOrderBefore = (await store.getSyncState()).queueCounter;
  const persisted = await store.getPendingTombstoneCleanup();
  const candidates = new Map<string, TombstoneCandidateIdentity>(
    Object.entries(persisted?.candidates ?? {}),
  );
  // Tombstones this confirming pass can confirm: those pending when the pass
  // BEGAN (CodeRabbit Major + follow-up, PR #41 round 9). The snapshot is taken
  // ONCE at the pass start (when `confirming` flips), NOT per page: a tombstone
  // first delivered on ANY page of the confirming pull (hasMore=true included)
  // needs its own follow-up pull from the NEXT terminal cursor, so it stays
  // pending with its original boundary until a subsequent pass confirms it.
  let passCandidates: Map<string, TombstoneCandidateIdentity> | null = null;
  let confirming = false;
  // Wipe generation (ADR-029): the generation this run pulls under. A
  // concurrent sync consumer CAN change it mid-run: the page/bootstrap
  // applies bind their response to this value and a superseded response
  // restarts the run with the fresh value (Greptile P1 + CodeRabbit Major,
  // PR #48) instead of rolling the recovery back.
  let generation = await store.getGeneration();
  const outcome: PullOutcome = {
    rounds: 0,
    applied: 0,
    skipped: 0,
    invalidDropped: 0,
    cursor: await store.getCursor(),
    resynced: false,
  };

  for (let round = 0; round < MAX_PULL_ROUNDS; round += 1) {
    assertRunBound(store, boundDatabase); // re-init during the previous await
    let response: PullResponse;
    try {
      response = await api.pull(outcome.cursor, limit, generation);
    } catch (err) {
      if (!isFullResyncRequired(err)) {
        throw err;
      }
      // Rule 6 / ADR-029: the cursor is below retained_seq or the generation
      // mismatched -> full bootstrap. A bootstrap response SUPERSEDED by a
      // concurrent generation change (another consumer committed a wipe or a
      // restore while the request was in flight) is rejected untouched: retry
      // under the freshly read generation, bounded - a still-contended run
      // gives up and the engine's next round retries.
      for (let attempt = 0; attempt < MAX_BOOTSTRAP_ATTEMPTS; attempt += 1) {
        generation = await store.getGeneration();
        const snapshot = await api.bootstrap();
        assertRunBound(store, boundDatabase); // before the bootstrap writes
        const bootstrap = await applyBootstrap(store, snapshot, generation);
        // CodeRabbit Minor, PR #41 round 9: the cursor comes from the bound
        // transaction, not a re-resolved store read - and the binding is
        // re-checked before publishing the result.
        assertRunBound(store, boundDatabase);
        if (bootstrap.superseded) {
          continue;
        }
        outcome.resynced = bootstrap.applied;
        outcome.rounds += 1;
        outcome.cursor = bootstrap.cursor;
        return outcome;
      }
      // Still superseded after the bounded attempts: no progress this round.
      outcome.cursor = await store.getCursor();
      return outcome;
    }
    outcome.rounds += 1;
    assertRunBound(store, boundDatabase); // response received: verify before writing
    const page = await applyPullPage(store, response.changes, response.nextCursor, {
      boundaryCounter: queueOrderBefore,
      generation: response.generation ?? 0,
      requestGeneration: generation,
    });
    if (page.superseded) {
      // Another consumer committed a generation change while this pull was in
      // flight: the page is stale and was rejected untouched. Restart under
      // the (cursor, generation) pair read by the SAME transaction that
      // rejected the page - re-reading the generation separately would pair
      // the transaction's stale cursor with a newer generation, and once other
      // devices raise the server cursor past it, both server gates pass and
      // the changes in between are skipped permanently (Greptile P1, PR #48
      // round 2). The loop bound caps the retries; the engine's next round
      // retries a still-contended run.
      generation = page.storedGeneration;
      outcome.cursor = page.cursor;
      continue;
    }
    outcome.applied += page.applied;
    outcome.skipped += page.skipped;
    outcome.invalidDropped += page.invalidDropped;
    outcome.cursor = page.cursor;
    for (const { profileId, tombstoneSeq } of page.deletedProfiles) {
      const current = candidates.get(profileId);
      // Reconcile the in-memory candidate with the committed identity (CodeRabbit
      // Major + follow-up, PR #41 round 12): the SAME seq re-delivered keeps the
      // stored identity (first-wins boundary); a DIFFERENT seq - including a
      // revival + re-tombstone ON THE SAME PAGE, where the page reports only the
      // FINAL revision - replaces it, so the confirming pass defers the new
      // identity instead of confirming it with the stale snapshot.
      if (current === undefined || current.tombstoneSeq !== tombstoneSeq) {
        candidates.set(profileId, { boundary: queueOrderBefore, tombstoneSeq });
      }
    }
    for (const profileId of page.revivedProfiles) {
      candidates.delete(profileId); // revival cancels the candidate (the page
      // transaction already acknowledged it; no ID-based re-acknowledgement -
      // CodeRabbit Minor, PR #41 round 9)
    }
    if (!response.hasMore || response.changes.length === 0) {
      if (candidates.size === 0) {
        return outcome; // nothing to confirm or clean
      }
      if (!confirming) {
        // Rule 16 confirmation (CodeRabbit Major, PR #41): pull once more from
        // the terminal cursor - a revival committed after the server read the
        // terminal response has a higher seq and only arrives here. The next
        // round IS the confirming pull; its terminal result authorizes the
        // cleanup of the candidates pending at the PASS start (snapshot now).
        confirming = true;
        passCandidates = new Map(candidates);
        continue;
      }
      // Confirming pass: confirm ONLY the candidates whose EXACT identity
      // {boundary, tombstoneSeq} was pending when the pass began (CodeRabbit
      // Major + follow-up, PR #41 rounds 9-11 - a profile ID is NOT enough: a
      // revival + re-tombstone DURING the pass produces a NEW identity that
      // needs its own follow-up pull). Each write re-asserts the account
      // binding after its await (CodeRabbit Major, PR #41 round 9 - a rebind
      // during isProfileDeleted must not let this stale run delete the NEW
      // account's ops).
      let deferred = false;
      for (const [profileId, identity] of candidates) {
        const snapshot = passCandidates?.get(profileId);
        if (
          snapshot === undefined ||
          snapshot.boundary !== identity.boundary ||
          snapshot.tombstoneSeq !== identity.tombstoneSeq
        ) {
          deferred = true; // delivered/changed during this pass: keep pending
          continue;
        }
        assertRunBound(store, boundDatabase);
        if (await store.isProfileDeleted(profileId)) {
          assertRunBound(store, boundDatabase); // after the await, before the write
          // Cleanup + identity-verified acknowledgement in ONE transaction.
          await store.deleteProfileOpsForConfirmedDeletion(profileId, identity.boundary, identity);
        } else {
          assertRunBound(store, boundDatabase);
          await store.removePendingTombstoneCandidate(profileId, identity);
        }
      }
      if (!deferred) {
        return outcome;
      }
      // Deferred tombstones stay pending with their original boundaries; the
      // NEXT round starts a new pass - its own start snapshot - and confirms
      // them from the new terminal cursor.
      passCandidates = new Map(candidates);
    }
  }
  return outcome;
}
