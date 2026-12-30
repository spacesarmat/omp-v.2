/**
 * Local store schema (plan 2, task 2.1).
 *
 * Source of truth: docs/knowledge/06-Backend/User Data and Sync.md (ADR-016).
 * Stores split in three groups:
 * - synchronized entities (progress, history, watchlist, favorites, ratings,
 *   lists, listItems, prefs, torrents, torrentMediaLinks, profiles);
 * - device-local infrastructure (meta incl. activeProfileId, outbox, cursor);
 * - device-local and NEVER synchronized: torrserverSources (TorrServer URLs
 *   and credential refs), torrentSources (per-device availability), mediaMeta
 *   (display cache: title, poster, year, rating), image caches. Export/import
 *   and sync must respect this split (task 2.4).
 *
 * Key layouts follow the spec exactly (composite IDB keyPaths):
 * - progress:      (profileId, mediaType, tmdbId, season, episode)
 * - history:       eventId
 * - watchlist/favorites/ratings: (profileId, mediaType, tmdbId)
 * - lists:         listId; listItems: (listId, mediaType, tmdbId)
 * - prefs:         (profileId, key)
 * - torrents:      infohash (canonical lowercase hex btih)
 * - torrentMediaLinks: (infohash, mediaType, tmdbId, season, episode)
 * - profiles:      profileId (FAMILY_PROFILE_ID is virtual, never stored)
 * - meta:          key; outbox: opId
 * - torrserverSources: sourceId; torrentSources: (sourceId, infohash, fileIndex)
 * - mediaMeta:     (mediaType, tmdbId)
 */

export interface StoreIndexSpec {
  name: string;
  keyPath: string | string[];
  unique?: boolean;
}

export interface StoreSpec {
  name: string;
  keyPath?: string | string[];
  autoIncrement?: boolean;
  indexes: StoreIndexSpec[];
}

/** Schema version this code targets. */
export const DB_SCHEMA_VERSION = 3;

const V1_STORES: readonly StoreSpec[] = Object.freeze([
  {
    name: 'progress',
    keyPath: ['profileId', 'mediaType', 'tmdbId', 'season', 'episode'],
    indexes: [
      { name: 'updatedAt', keyPath: 'updatedAt' },
      { name: 'byProfile', keyPath: 'profileId' },
    ],
  },
  {
    name: 'outbox',
    keyPath: 'opId',
    indexes: [
      { name: 'createdAt', keyPath: 'createdAt' },
      { name: 'entity', keyPath: 'entity' },
    ],
  },
  { name: 'meta', keyPath: 'key', indexes: [] },
]);

const V2_STORES: readonly StoreSpec[] = Object.freeze([
  ...V1_STORES,
  {
    name: 'history',
    keyPath: 'eventId',
    indexes: [
      { name: 'startedAt', keyPath: 'startedAt' },
      { name: 'byProfile', keyPath: 'profileId' },
    ],
  },
  {
    name: 'watchlist',
    keyPath: ['profileId', 'mediaType', 'tmdbId'],
    indexes: [
      { name: 'addedAt', keyPath: 'addedAt' },
      { name: 'byProfile', keyPath: 'profileId' },
    ],
  },
  {
    name: 'favorites',
    keyPath: ['profileId', 'mediaType', 'tmdbId'],
    indexes: [
      { name: 'addedAt', keyPath: 'addedAt' },
      { name: 'byProfile', keyPath: 'profileId' },
    ],
  },
  {
    name: 'ratings',
    keyPath: ['profileId', 'mediaType', 'tmdbId'],
    indexes: [{ name: 'byProfile', keyPath: 'profileId' }],
  },
  {
    name: 'lists',
    keyPath: 'listId',
    indexes: [
      { name: 'byProfile', keyPath: 'profileId' },
      { name: 'createdAt', keyPath: 'createdAt' },
    ],
  },
  {
    name: 'listItems',
    keyPath: ['listId', 'mediaType', 'tmdbId'],
    indexes: [{ name: 'listId', keyPath: 'listId' }],
  },
  {
    name: 'prefs',
    keyPath: ['profileId', 'key'],
    indexes: [{ name: 'byProfile', keyPath: 'profileId' }],
  },
  {
    name: 'torrents',
    keyPath: 'infohash',
    indexes: [
      { name: 'lastUsedAt', keyPath: 'lastUsedAt' },
      { name: 'addedAt', keyPath: 'addedAt' },
    ],
  },
  {
    name: 'torrentMediaLinks',
    keyPath: ['infohash', 'mediaType', 'tmdbId', 'season', 'episode'],
    indexes: [
      { name: 'byMedia', keyPath: ['mediaType', 'tmdbId'] },
      { name: 'addedAt', keyPath: 'addedAt' },
    ],
  },
  {
    name: 'profiles',
    keyPath: 'profileId',
    indexes: [{ name: 'kind', keyPath: 'kind' }],
  },
  {
    name: 'torrserverSources',
    keyPath: 'sourceId',
    indexes: [],
  },
  {
    name: 'torrentSources',
    keyPath: ['sourceId', 'infohash', 'fileIndex'],
    indexes: [{ name: 'sourceId', keyPath: 'sourceId' }],
  },
]);

const V3_STORES: readonly StoreSpec[] = Object.freeze([
  ...V2_STORES,
  {
    // ADR-030 Final Amendment 2 / mobile spec: device-local display cache
    // (title, poster, year, rating); never synced or exported.
    name: 'mediaMeta',
    keyPath: ['mediaType', 'tmdbId'],
    indexes: [],
  },
]);

/** Store layout per schema version (drives the migration chain). */
export const VERSION_STORES: Readonly<Record<number, readonly StoreSpec[]>> =
  Object.freeze({
    1: V1_STORES,
    2: V2_STORES,
    3: V3_STORES,
  });

/** Every store of the current schema (task 2.1 assertion target). */
export const USER_DATA_STORES: readonly StoreSpec[] =
  VERSION_STORES[DB_SCHEMA_VERSION] ?? [];

/** Device-local stores that sync/export must never touch (spec lines 89-91). */
export const DEVICE_LOCAL_STORES: readonly string[] = Object.freeze([
  'torrserverSources',
  'torrentSources',
  'meta',
  'outbox',
  'mediaMeta',
]);
