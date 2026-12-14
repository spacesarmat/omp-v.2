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
 * - Rule 16: tombstone cleanup candidates (profiles + the original pre-pull
 *   cutoff) persist with each page cursor and are confirmed by one extra pull
 *   from the terminal cursor before any outbox deletion (CodeRabbit
 *   Major+Minor, PR #41; spec rule 16 «подтверждающий pull»).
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

import { UserDataError } from '../errors.js';
import {
  markProfilesRecoveryObservedInTx,
  mergePendingTombstoneCleanupInTx,
  readCursorInTx,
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
   * The rule-16 pending tombstone cleanup candidate of the running pull:
   * the ORIGINAL pre-pull cutoff plus the profiles observed so far. It is
   * persisted atomically with the page cursor, so a transport failure between
   * pages cannot lose the candidate set or the original boundary (CodeRabbit
   * Minor, PR #41).
   */
  pendingCleanup?: { cutoff: number; profiles: ReadonlySet<string> };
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
 * - `deletedProfiles` lists the profiles this page delivered as tombstones;
 *   `revivedProfiles` the ones it delivered alive (they cancel a pending
 *   cleanup candidate). pullPending confirms candidates after full pagination
 *   and a confirming pull, then runs the rule-16 outbox cleanup.
 *
 * Atomic cursor guard (CodeRabbit Major, PR #41): the committed cursor is
 * read INSIDE the write transaction (readCursorInTx) and the page is filtered
 * and its new cursor computed from that value before any row change - a
 * bootstrap committing between a pre-transaction read and this transaction
 * can no longer be overwritten by older rows with a regressed cursor. The
 * wipe-target reads run in the SAME transaction (chained from the cursor
 * read; every request is issued synchronously, so no await gap can
 * auto-commit the transaction mid-apply).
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
  // progress/history when a profile tombstone can trigger the rule-16 cascade.
  const storeNames = new Set<string>(['meta']);
  for (const change of changes) {
    if (change.entity in ENTITY_STORES) {
      storeNames.add(ENTITY_STORES[change.entity]!);
    }
    if (change.entity === 'profile' && change.deleted === true) {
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
    const recoveryObserved = new Set<string>();
    for (const change of valid) {
      if (change.entity !== 'profile') {
        continue;
      }
      const profileId = profileIdOf(change);
      if (profileId === undefined || profileId === FAMILY_PROFILE_ID) {
        continue;
      }
      if (change.deleted === true) {
        deletedProfiles.push(profileId);
      } else {
        revivedProfiles.push(profileId);
      }
      if (change.deleted === true || change.fields['progressHistoryWiped'] === true) {
        recoveryObserved.add(profileId);
      }
    }

    /** Writes every valid row, the wipe cascade, the observation markers, the
     * pending cleanup candidate and the cursor - all in this transaction. */
    const applyAll = (wipe: WipeTargets | undefined): void => {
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
      if (wipe !== undefined) {
        const progressOs = tx.objectStore('progress');
        for (const key of wipe.progressKeys) {
          progressOs.delete(key);
        }
        const historyOs = tx.objectStore('history');
        for (const key of wipe.historyKeys) {
          historyOs.delete(key);
        }
        if (wipe.activeProfileId !== undefined && profileWipe.has(wipe.activeProfileId)) {
          tx.objectStore('meta').delete(ACTIVE_PROFILE_META_KEY);
        }
      }
      if (recoveryObserved.size > 0) {
        markProfilesRecoveryObservedInTx(tx, [...recoveryObserved]);
      }
      // Persist the rule-16 pending cleanup candidate atomically with the
      // page cursor (CodeRabbit Minor, PR #41).
      mergePendingTombstoneCleanupInTx(
        tx,
        deletedProfiles,
        revivedProfiles,
        options.pendingCleanup?.cutoff,
      );
      cursor = Math.max(cursorBefore, nextCursor, maxSeq);
      setCursorInTx(tx, cursor);
      applied = valid.length;
    };

    if (profileWipe.size === 0) {
      applyAll(undefined);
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
        applyAll({ progressKeys, historyKeys, activeProfileId });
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
 * Rule-16 tombstone cleanup (CodeRabbit Major+Minor, PR #41):
 * - the candidate set (tombstoned profiles) and the ORIGINAL pre-pull cutoff
 *   are persisted atomically with each page cursor, so a transport failure
 *   between pages cannot lose them; a retry resumes with the persisted
 *   candidate and its original boundary;
 * - the first terminal response does NOT authorize deletion: a revival
 *   committed after the server read the tombstone response has a higher seq
 *   and is not in it, so a CONFIRMING pull runs from the terminal cursor
 *   (pull until hasMore=false); revivals delivered there cancel the
 *   candidate;
 * - only then are the still-deleted profiles' pre-cutoff progress/history
 *   ops removed (cleanConfirmedDeletions) and the candidate cleared.
 */
export async function pullPending(
  api: SyncApi,
  store: UserDataStore,
  options: PullPendingOptions = {},
): Promise<PullOutcome> {
  const limit = options.limit ?? DEFAULT_PULL_LIMIT;
  // Rule-16 tombstone-cleanup threshold (CodeRabbit Minor, PR #41): the queue
  // counter at the START of this run - or the persisted cutoff of an
  // interrupted earlier run (the original boundary wins). Progress/history ops
  // of confirmed-deleted profiles are removed from the outbox only when they
  // were queued at or before this cutoff; ops written during/after the run
  // stay for the explicit keep/discard choice (spec: «op'и, записанные после
  // начала первого pull ... очисткой не удаляются»).
  const queueOrderBefore = (await store.getSyncState()).queueCounter;
  const persisted = await store.getPendingTombstoneCleanup();
  const cutoff = persisted?.cutoff ?? queueOrderBefore;
  const deletedProfiles = new Set<string>(persisted?.profiles ?? []);
  const pendingCleanup = { cutoff, profiles: deletedProfiles };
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
    let response: PullResponse;
    try {
      response = await api.pull(outcome.cursor, limit);
    } catch (err) {
      if (!isFullResyncRequired(err)) {
        throw err;
      }
      // Rule 6: the cursor is below retained_seq -> full bootstrap once.
      const snapshot = await api.bootstrap();
      outcome.resynced = await applyBootstrap(store, snapshot);
      outcome.rounds += 1;
      outcome.cursor = await store.getCursor();
      return outcome;
    }
    outcome.rounds += 1;
    const page = await applyPullPage(store, response.changes, response.nextCursor, {
      pendingCleanup,
    });
    outcome.applied += page.applied;
    outcome.skipped += page.skipped;
    outcome.invalidDropped += page.invalidDropped;
    outcome.cursor = page.cursor;
    for (const profileId of page.deletedProfiles) {
      deletedProfiles.add(profileId);
    }
    for (const profileId of page.revivedProfiles) {
      deletedProfiles.delete(profileId); // revival cancels the candidate
    }
    if (!response.hasMore || response.changes.length === 0) {
      if (deletedProfiles.size === 0 || confirming) {
        // Pagination complete and (when candidates exist) confirmed by the
        // confirming pull: run the rule-16 cleanup and clear the candidate.
        await cleanConfirmedDeletions(store, deletedProfiles, cutoff);
        await store.clearPendingTombstoneCleanup();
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
 * completed (CodeRabbit Major+Minor, PR #41): for each candidate profile the
 * local row state is the confirmation - a revival (delivered by any page or
 * the wipe-marker restore flow) leaves the row alive, so the profile's
 * pending ops are KEPT for the explicit keep/discard choice; a profile that
 * still reads as deleted gets its pre-cutoff progress/history ops removed
 * (the store re-checks liveness inside the cleanup transaction).
 */
async function cleanConfirmedDeletions(
  store: UserDataStore,
  deletedProfiles: ReadonlySet<string>,
  cutoff: number,
): Promise<void> {
  for (const profileId of deletedProfiles) {
    if (await store.isProfileDeleted(profileId)) {
      await store.deleteProfileOpsForConfirmedDeletion(profileId, cutoff);
    }
  }
}
