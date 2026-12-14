/**
 * Family screen aggregation (plan 2, task 2.8).
 *
 * Spec: docs/knowledge/06-Backend/User Data and Sync.md («Профили и
 * семейный экран»). All three views are READ-ONLY aggregations over the
 * per-profile stores, restricted to profiles with familyVisible=true that
 * are not tombstoned; they never write rows and never queue outbox ops.
 * The family virtual profile (FAMILY_PROFILE_ID) can never own data: every
 * write surface already rejects it locally (PROFILE_FAMILY_READONLY).
 */

import { CONTINUE_MIN_POSITION_RATIO } from './store.js';
import type { UserDataStore } from './store.js';
import type {
  Cursor,
  HistoryEvent,
  HistoryPage,
  MediaType,
  Profile,
  Progress,
  WatchlistItem,
} from './types.js';

/**
 * Family "continue watching" upper bound: rows at >= 95% of the runtime are
 * considered finished and drop off the family screen (task 2.8 brief).
 * STRICT - exactly 95% is excluded.
 */
export const FAMILY_CONTINUE_MAX_POSITION_RATIO = 0.95;

export interface FamilyContinueItem extends Progress {
  /** Display name of the owning profile (profile badge). */
  profileName: string;
}

export interface FamilyWatchlistItem {
  mediaType: MediaType;
  tmdbId: number;
  /** Latest addedAt among the profiles that watchlisted this media. */
  addedAt: number;
  /** Every visible profile that has this media on its watchlist. */
  profileIds: string[];
  profileNames: string[];
}

export interface FamilyQueryOptions {
  /** Restrict the aggregation to one profile (still must be visible). */
  profileId?: string;
  /** Result cap; default 50. */
  limit?: number;
}

const DEFAULT_LIMIT = 50;

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
    tx.onerror = () => reject(tx.error ?? new Error('transaction error'));
  });
}

async function getAll<T>(store: UserDataStore, name: string): Promise<T[]> {
  const tx = store.database.db.transaction(name, 'readonly');
  const request = tx.objectStore(name).getAll();
  const rows = await new Promise<T[]>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result as T[]);
    request.onerror = () => reject(request.error);
  });
  await txDone(tx);
  return rows;
}

/** Live, family-visible profiles (optionally scoped to one profileId). */
async function visibleProfiles(
  store: UserDataStore,
  opts: FamilyQueryOptions,
): Promise<Profile[]> {
  const rows = await getAll<Profile>(store, 'profiles');
  return rows.filter(
    (p) =>
      p.deleted !== true &&
      p.familyVisible === true &&
      (opts.profileId === undefined || p.profileId === opts.profileId),
  );
}

function profileMap(profiles: readonly Profile[]): Map<string, Profile> {
  return new Map(profiles.map((p) => [p.profileId, p]));
}

/** True when `candidate` is a later episode of the same series. */
function isLaterEpisode(candidate: Progress, current: Progress): boolean {
  if (candidate.season !== current.season) {
    return candidate.season > current.season;
  }
  return candidate.episode > current.episode;
}

/**
 * "Continue watching" for the family screen: progress rows of visible
 * profiles, one card per (mediaType, tmdbId). The winning row is the one
 * with the latest updatedAt (later episode breaks ties - series collapse
 * to their last episode). Completed rows and rows at >= 95% of the runtime
 * are excluded; sorted updatedAt desc.
 */
export async function familyContinueWatching(
  store: UserDataStore,
  opts: FamilyQueryOptions = {},
): Promise<FamilyContinueItem[]> {
  const limit = opts.limit ?? DEFAULT_LIMIT;
  const profiles = await visibleProfiles(store, opts);
  if (profiles.length === 0) {
    return [];
  }
  const visible = profileMap(profiles);

  const rows = await getAll<Progress>(store, 'progress');
  const eligible = rows.filter(
    (p) =>
      p.deleted !== true &&
      visible.has(p.profileId) &&
      p.durationMs > 0 &&
      !p.completed &&
      p.positionMs > p.durationMs * CONTINUE_MIN_POSITION_RATIO &&
      p.positionMs < p.durationMs * FAMILY_CONTINUE_MAX_POSITION_RATIO,
  );

  const best = new Map<string, Progress>();
  for (const p of eligible) {
    const key = `${p.mediaType}|${String(p.tmdbId)}`;
    const current = best.get(key);
    if (current === undefined) {
      best.set(key, p);
      continue;
    }
    if (
      p.updatedAt > current.updatedAt ||
      (p.updatedAt === current.updatedAt && isLaterEpisode(p, current))
    ) {
      best.set(key, p);
    }
  }

  return [...best.values()]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, limit)
    .map((p) => ({
      ...p,
      profileName: visible.get(p.profileId)?.name ?? '',
    }));
}

/**
 * Merged history feed for the family screen: events of visible profiles
 * (optionally one profile), newest first. Same pagination contract as
 * listHistory: `page` is an exclusive startedAt cursor (0 = from newest),
 * `nextCursor` continues the walk and is null on the last page.
 */
export async function familyHistory(
  store: UserDataStore,
  page: Cursor,
  limit: number,
  opts: FamilyQueryOptions = {},
): Promise<HistoryPage> {
  const profiles = await visibleProfiles(store, opts);
  if (profiles.length === 0) {
    return { events: [], nextCursor: null };
  }
  const visible = profileMap(profiles);

  const rows = await getAll<HistoryEvent>(store, 'history');
  const filtered = rows.filter(
    (e) => e.deleted !== true && visible.has(e.profileId),
  );
  const sorted = [...filtered].sort(
    (a, b) =>
      b.startedAt - a.startedAt ||
      (a.eventId < b.eventId ? 1 : a.eventId > b.eventId ? -1 : 0),
  );
  const paged = page > 0 ? sorted.filter((e) => e.startedAt < page) : sorted;
  const slice = paged.slice(0, limit);
  const hasMore = paged.length > slice.length;
  return {
    events: slice.map((e) => ({ ...e })),
    nextCursor:
      hasMore && slice.length > 0
        ? slice[slice.length - 1]!.startedAt
        : null,
  };
}

/**
 * Union watchlist for the family screen: one entry per (mediaType, tmdbId)
 * with the list of visible profiles that watchlisted it, sorted by the
 * latest addedAt desc. Read-only: never writes, never queues outbox ops.
 */
export async function familyWatchlist(
  store: UserDataStore,
  opts: FamilyQueryOptions = {},
): Promise<FamilyWatchlistItem[]> {
  const limit = opts.limit ?? DEFAULT_LIMIT;
  const profiles = await visibleProfiles(store, opts);
  if (profiles.length === 0) {
    return [];
  }
  const visible = profileMap(profiles);

  const rows = await getAll<WatchlistItem>(store, 'watchlist');
  const grouped = new Map<
    string,
    { mediaType: MediaType; tmdbId: number; addedAt: number; profileIds: string[] }
  >();
  for (const w of rows) {
    if (w.deleted === true || !visible.has(w.profileId)) {
      continue;
    }
    const key = `${w.mediaType}|${String(w.tmdbId)}`;
    const entry = grouped.get(key);
    if (entry === undefined) {
      grouped.set(key, {
        mediaType: w.mediaType,
        tmdbId: w.tmdbId,
        addedAt: w.addedAt,
        profileIds: [w.profileId],
      });
      continue;
    }
    entry.addedAt = Math.max(entry.addedAt, w.addedAt);
    if (!entry.profileIds.includes(w.profileId)) {
      entry.profileIds.push(w.profileId);
    }
  }

  return [...grouped.values()]
    .sort((a, b) => b.addedAt - a.addedAt)
    .slice(0, limit)
    .map((entry) => ({
      ...entry,
      profileIds: [...entry.profileIds].sort(),
      profileNames: entry.profileIds
        .map((id) => visible.get(id)?.name ?? '')
        .sort(),
    }));
}
