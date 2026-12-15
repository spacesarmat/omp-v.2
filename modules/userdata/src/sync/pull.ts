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
import { UserDataError } from '../errors.js';
import {
  markProfilesRecoveryObservedInTx,
  mergePendingTombstoneCleanupInTx,
  readCursorInTx,
  readSyncStateInTx,
  recordAppliedWipeEpochInTx,
  recordRecoveryBoundaryInTx,
  setCursorInTx,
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
 * Server epochs are bigint counters serialized as decimal strings, so they
 * compare numerically; for a non-numeric (opaque) epoch any DIFFERENT value
 * counts as newer - each distinct epoch applies once, the same epoch never
 * re-applies (CodeRabbit Major, PR #41 round 8).
 */
function isNewerWipeEpoch(epoch: string, applied: string | undefined): boolean {
  if (applied === undefined) {
    return true;
  }
  const e = Number(epoch);
  const a = Number(applied);
  if (Number.isFinite(e) && Number.isFinite(a)) {
    return e > a;
  }
  return epoch !== applied;
}

/**
 * True when a local progress/history row's epoch is strictly OLDER than the
 * wipe epoch (the row is stale pre-deletion activity and must be removed; the
 * plan keeps rows with epoch >= E, including rows pulled during the deferral
 * window). Epoch-less rows are KEPT: they get stamped before the wipe applies
 * (plan), and an unparseable epoch is never a reason to delete on a guess.
 */
function isStaleRowEpoch(rowEpoch: unknown, wipeEpoch: string): boolean {
  if (typeof rowEpoch !== 'string' || rowEpoch === '') {
    return false;
  }
  const r = Number(rowEpoch);
  const e = Number(wipeEpoch);
  if (Number.isFinite(r) && Number.isFinite(e)) {
    return r < e;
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
 * Puts a server torrent revision while PRESERVING a locally pending
 * metadataConflict marker (CodeRabbit Minor, PR #41): the server never
 * stores metadataConflict=true (the client flags it on conflict and the UI
 * confirms it later - spec «Дубликаты торрентов»), so every server revision
 * arrives with the flag false/absent and must not clear a marker that is
 * still awaiting user confirmation. The get->put runs in the SAME
 * transaction as the rest of the page apply, so the merge is atomic with
 * the cursor update. An errored get aborts the transaction loudly (the
 * unhandled request error propagates to the transaction).
 */
function putTorrentRevision(tx: IDBTransaction, row: Record<string, unknown>): void {
  const os = tx.objectStore('torrents');
  const request = os.get(row['infohash'] as IDBValidKey);
  request.onsuccess = () => {
    const existing = request.result as { metadataConflict?: unknown } | undefined;
    os.put(
      existing?.metadataConflict === true && row['metadataConflict'] !== true
        ? { ...row, metadataConflict: true }
        : row,
    );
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
 * - torrent/torrentMediaLinks rows are stamped with the server `seq` so a
 *   later revive op can bind baseSeq to the OBSERVED tombstone seq (rule 11;
 *   revivals never rebase);
 * - torrent rows keep a locally pending metadataConflict marker when the
 *   server revision does not carry it (putTorrentRevision; the server never
 *   stores the flag, so its revisions must not clear the UI-confirmation
 *   marker - CodeRabbit Minor, PR #41);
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
  options: ApplyPullPageOptions = {},
): Promise<{
  applied: number;
  skipped: number;
  invalidDropped: number;
  cursor: number;
  deletedProfiles: string[];
  revivedProfiles: string[];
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
  const deletedProfiles: string[] = [];
  const revivedProfiles: string[] = [];

  readCursorInTx(tx, (cursorBefore) => {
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
    // change on the same page revives it — the device observed the deletion, so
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
    const finalStates = new Map<string, boolean>(); // true = deleted
    const markerEpochs = new Map<string, string>(); // last alive revision with the marker
    for (const change of valid) {
      if (change.entity !== 'profile') {
        continue;
      }
      const profileId = profileIdOf(change);
      if (profileId === undefined || profileId === FAMILY_PROFILE_ID) {
        continue;
      }
      finalStates.set(profileId, change.deleted === true);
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
      if (finalStates.get(profileId) === false) {
        markerWipes.set(profileId, epoch);
      }
    }
    for (const [profileId, deleted] of finalStates) {
      if (deleted) {
        deletedProfiles.push(profileId);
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
        // row aborts the whole transaction loudly (atomic apply). Torrent and
        // torrentMediaLinks rows additionally carry the server seq (revival
        // binding, rule 11).
        const fields =
          change.entity === 'torrent' || change.entity === 'torrentMediaLinks'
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
      // pre-deletion rows and record the applied epoch so each wipe epoch
      // applies exactly once. Unresolved outbox ops are NOT touched - they go
      // through the explicit keep/discard flow (spec rule 16).
      for (const marker of markers) {
        for (const key of marker.progressKeys) {
          tx.objectStore('progress').delete(key);
        }
        for (const key of marker.historyKeys) {
          tx.objectStore('history').delete(key);
        }
        recordAppliedWipeEpochInTx(tx, marker.profileId, marker.epoch);
      }
      if (recoveryObserved.size > 0) {
        markProfilesRecoveryObservedInTx(tx, [...recoveryObserved]);
      }
      // Persist the rule-16 pending cleanup candidate atomically with the
      // page cursor (CodeRabbit Minor, PR #41): existing boundaries are never
      // replaced (round 8 Major - an overlapping run must not widen them).
      mergePendingTombstoneCleanupInTx(
        tx,
        deletedProfiles,
        revivedProfiles,
        options.boundaryCounter,
      );
      cursor = Math.max(cursorBefore, nextCursor, maxSeq);
      setCursorInTx(tx, cursor);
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
  });
  await done(tx);

  return { applied, skipped, invalidDropped, cursor, deletedProfiles, revivedProfiles };
}

/**
 * Applies a bootstrap snapshot atomically: the snapshot rows REPLACE every
 * syncable store (stores missing from the snapshot are cleared), the cursor
 * and a recovery boundary commit in the SAME transaction (spec: bootstrap
 * applies snapshot and cursor atomically; rule 16 recovery point).
 * The outbox is NOT touched (rule 12: bootstrap never acks ops) and
 * device-local stores/meta keys are never cleared.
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
 * Returns true when the snapshot was applied, false when rejected as stale.
 */
async function applyBootstrap(
  store: UserDataStore,
  response: BootstrapResponse,
): Promise<boolean> {
  const stores = [...EXPORT_STORES, 'meta'];
  const tx = store.database.db.transaction(stores, 'readwrite');
  let applied = false;

  // The cursor read runs first, inside the transaction; every later request
  // is issued from its success callback, so the transaction stays alive until
  // done(tx) resolves; an errored read aborts the transaction loudly
  // (nothing is replaced).
  readCursorInTx(tx, (cursorBefore) => {
    if (response.cursor < cursorBefore) {
      return; // stale snapshot: no further requests -> tx commits empty
    }
    // Read the current torrents FIRST (same transaction), then clear + write
    // the snapshot + cursor in the request's onsuccess.
    const existingRequest = tx.objectStore('torrents').getAll();
    existingRequest.onsuccess = () => {
      const conflicted = new Set<string>();
      for (const row of existingRequest.result as Array<Record<string, unknown>>) {
        if (row['metadataConflict'] === true && typeof row['infohash'] === 'string') {
          conflicted.add(row['infohash']);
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
            name === 'torrents' &&
              row['metadataConflict'] !== true &&
              typeof row['infohash'] === 'string' &&
              conflicted.has(row['infohash'])
              ? { ...row, metadataConflict: true }
              : row,
          );
        }
      }
      const cursor = Math.max(cursorBefore, response.cursor);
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
      recordRecoveryBoundaryInTx(tx);
      applied = true;
    };
  });
  await done(tx);
  return applied;
}

/**
 * Drains the pull feed: one pull per round, resuming from nextCursor while
 * hasMore. On a FULL_RESYNC_REQUIRED signal (rule 6) it performs a single
 * bootstrap and stops; other transport errors propagate unchanged (a lost
 * pull must never look like an empty one).
 *
 * Rule-16 tombstone cleanup (CodeRabbit Major+Minor, PR #41 rounds 7-8):
 * - per-profile recovery boundaries are persisted atomically with each page
 *   cursor, so a transport failure between pages cannot lose them; a retry
 *   resumes with the persisted boundaries and assigns newly observed
 *   profiles its own run-start counter;
 * - the first terminal response does NOT authorize deletion: a revival
 *   committed after the server read the tombstone response has a higher seq
 *   and is not in it, so a CONFIRMING pull runs from the terminal cursor
 *   (pull until hasMore=false); revivals delivered there cancel the
 *   candidate;
 * - only then are the still-deleted profiles' progress/history ops queued at
 *   or below THEIR OWN boundary removed (cleanConfirmedDeletions), and the
 *   run acknowledges ONLY the candidates it processed - candidates committed
 *   by another overlapping run survive, staying retryable.
 *
 * Account binding (CodeRabbit Major security, PR #41 round 8): the run is
 * bound to the account database active at start and every write phase (page
 * apply, bootstrap, cleanup) asserts the binding before it writes, so a
 * mid-flight re-init to another account rejects the stale run (ACCOUNT_REBOUND)
 * instead of writing account A's changes into account B's database.
 */
export async function pullPending(
  api: SyncApi,
  store: UserDataStore,
  options: PullPendingOptions = {},
): Promise<PullOutcome> {
  const limit = options.limit ?? DEFAULT_PULL_LIMIT;
  const boundDatabase = store.database;
  // Rule-16 per-profile recovery boundaries (plan: `recoveryBoundaries[profileId]`):
  // the queue counter at the START of this run is the boundary assigned to
  // profiles whose tombstone this run delivers for the FIRST time; profiles
  // persisted by an interrupted earlier run keep their stored boundary (an
  // existing boundary is never replaced - CodeRabbit Major, PR #41 round 8).
  // Progress/history ops of confirmed-deleted profiles are removed only when
  // queued at or below the profile's OWN boundary; ops written after it stay
  // for the explicit keep/discard choice (spec: «op'и, записанные после
  // начала первого pull ... очисткой не удаляются»).
  const queueOrderBefore = (await store.getSyncState()).queueCounter;
  const persisted = await store.getPendingTombstoneCleanup();
  const candidates = new Map<string, number>(
    Object.entries(persisted?.boundaries ?? {}),
  );
  // Profiles this run processed (delivered as tombstone/revival on any page,
  // or confirmed at cleanup): the ONLY ones removed from the persisted record
  // (CodeRabbit Minor, PR #41 round 8 - targeted acknowledgement).
  const processed = new Set<string>();
  let confirming = false;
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
      response = await api.pull(outcome.cursor, limit);
    } catch (err) {
      if (!isFullResyncRequired(err)) {
        throw err;
      }
      // Rule 6: the cursor is below retained_seq -> full bootstrap once.
      const snapshot = await api.bootstrap();
      assertRunBound(store, boundDatabase); // before the bootstrap writes
      outcome.resynced = await applyBootstrap(store, snapshot);
      outcome.rounds += 1;
      outcome.cursor = await store.getCursor();
      return outcome;
    }
    outcome.rounds += 1;
    assertRunBound(store, boundDatabase); // response received: verify before writing
    const page = await applyPullPage(store, response.changes, response.nextCursor, {
      boundaryCounter: queueOrderBefore,
    });
    outcome.applied += page.applied;
    outcome.skipped += page.skipped;
    outcome.invalidDropped += page.invalidDropped;
    outcome.cursor = page.cursor;
    for (const profileId of page.deletedProfiles) {
      if (!candidates.has(profileId)) {
        candidates.set(profileId, queueOrderBefore); // first delivery: run-start counter
      }
      processed.add(profileId);
    }
    for (const profileId of page.revivedProfiles) {
      candidates.delete(profileId); // revival cancels the candidate
      processed.add(profileId);
    }
    if (!response.hasMore || response.changes.length === 0) {
      if (candidates.size === 0 || confirming) {
        // Pagination complete and (when candidates exist) confirmed by the
        // confirming pull: run the rule-16 cleanup with each profile's own
        // boundary, then acknowledge ONLY the processed candidates.
        for (const profileId of candidates.keys()) {
          processed.add(profileId);
        }
        assertRunBound(store, boundDatabase); // before the cleanup writes
        await cleanConfirmedDeletions(store, candidates, boundDatabase);
        await store.removePendingTombstoneCleanupProfiles([...processed]);
        return outcome;
      }
      // Rule 16 confirmation (CodeRabbit Major, PR #41): pull once more from
      // the terminal cursor - a revival committed after the server read the
      // terminal response has a higher seq and only arrives here. The next
      // round IS the confirming pull; a terminal result now authorizes the
      // cleanup.
      confirming = true;
    }
  }
  return outcome;
}

/**
 * Rule-16 tombstone cleanup after pagination AND the confirming pull
 * completed (CodeRabbit Major+Minor, PR #41 rounds 7-8): for each candidate
 * profile the local row state is the confirmation - a revival (delivered by
 * any page or the wipe-marker restore flow) leaves the row alive, so the
 * profile's pending ops are KEPT for the explicit keep/discard choice; a
 * profile that still reads as deleted gets its progress/history ops queued at
 * or below its OWN recovery boundary removed (the store re-checks liveness
 * inside the cleanup transaction).
 */
async function cleanConfirmedDeletions(
  store: UserDataStore,
  candidates: ReadonlyMap<string, number>,
  boundDatabase: UserDataDatabase,
): Promise<void> {
  for (const [profileId, boundary] of candidates) {
    assertRunBound(store, boundDatabase); // re-init during the previous await
    if (await store.isProfileDeleted(profileId)) {
      await store.deleteProfileOpsForConfirmedDeletion(profileId, boundary);
    }
  }
}
