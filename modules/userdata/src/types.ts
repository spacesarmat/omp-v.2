/**
 * User Data domain types (plan 2).
 *
 * Shapes follow docs/knowledge/06-Backend/User Data and Sync.md (ADR-016).
 * `mediaType` is {movie, tv}; movies use season = episode = 0; `tmdbId` is
 * the only media identifier.
 */

export type MediaType = 'movie' | 'tv';

/** Playback progress; key (profileId, mediaType, tmdbId, season, episode). */
export interface Progress {
  profileId: string;
  mediaType: MediaType;
  tmdbId: number;
  season: number;
  episode: number;
  positionMs: number;
  durationMs: number;
  completed: boolean;
  updatedAt: number;
  /** Write-epoch of the profile at write time (spec: profile data). */
  dataEpoch?: string;
  /** Soft-delete marker (tombstoned with a deleted profile, plan 2.5). */
  deleted?: boolean;
}

export type OutboxEntity =
  | 'progress'
  | 'history'
  | 'watchlist'
  | 'favorites'
  | 'ratings'
  | 'lists'
  | 'listItems'
  | 'prefs'
  | 'torrent'
  | 'torrentMediaLinks'
  | 'profile';

/**
 * A durable, ordered unit for the sync push queue. `opId` is the dedupe
 * key: re-putting the same opId replaces, never duplicates.
 */
export interface OutboxOp {
  opId: string;
  entity: OutboxEntity;
  /** Canonical string form of the entity key (order-stable). */
  entityKey: string;
  /** Serialized entity payload pushed as `fields`. */
  fields: Record<string, unknown>;
  deleted?: boolean;
  intent?: 'add' | 'update';
  revive?: boolean;
  /** Profile dataEpoch at enqueue time (required for progress/history ops). */
  profileDataEpoch?: string;
  createdAt: number;
  clientTime?: number;
}

/** Input for enqueue(); opId/createdAt are filled by the store. */
export type OutboxOpInput = Omit<OutboxOp, 'opId' | 'createdAt'> & {
  opId?: string;
  createdAt?: number;
};

/** Sync cursor: last applied server seq (device-local, never synced). */
export type Cursor = number;

/**
 * Virtual family-screen profile (spec): aggregates personal profiles with
 * familyVisible=true; never stored, never a data owner. Writes that target it
 * are rejected locally (PROFILE_FAMILY_READONLY).
 */
export const FAMILY_PROFILE_ID = '00000000-0000-0000-0000-000000000001';

export type ProfileKind = 'adult' | 'kids';

/** A personal profile row (profiles store). The family screen has no row. */
export interface Profile {
  profileId: string;
  kind: ProfileKind;
  name: string;
  /** Shown on the family screen (default: adult=true, kids=false). */
  familyVisible: boolean;
  /** Soft-delete marker; rows are purged after the 30-day retention (spec). */
  deleted?: boolean;
  createdAt: number;
  updatedAt?: number;
}

/** Watchlist entry; key (profileId, mediaType, tmdbId). */
export interface WatchlistItem {
  profileId: string;
  mediaType: MediaType;
  tmdbId: number;
  addedAt: number;
  deleted?: boolean;
}

/**
 * Torrent library record; key = canonical lowercase hex infohash (spec).
 * Account-level: shared by all profiles. `seq` is assigned by the server.
 */
export interface Torrent {
  infohash: string;
  title: string;
  sizeBytes: number;
  category?: string;
  /** Release year when known (fuzzy duplicate matching, plan 2.6). */
  year?: number;
  addedAt: number;
  lastUsedAt: number;
  /** Set when sync delivered different metadata (spec: TORRENT_METADATA_MISMATCH). */
  metadataConflict: boolean;
  deleted?: boolean;
  seq?: number;
}

/**
 * Torrent <-> media link; key (infohash, mediaType, tmdbId, season, episode).
 * Several torrents may link the same media (allowed with a warning); the
 * user picks `preferred` (resolved by seq on the server, ADR-019).
 */
export interface TorrentMediaLink {
  infohash: string;
  mediaType: MediaType;
  tmdbId: number;
  season: number;
  episode: number;
  fileIndex?: number;
  preferred: boolean;
  addedAt: number;
  deleted?: boolean;
  seq?: number;
}

/** Playback history event; key = eventId (spec: history store). */
export interface HistoryEvent {
  eventId: string;
  profileId: string;
  mediaType: MediaType;
  tmdbId: number;
  season: number;
  episode: number;
  positionMs: number;
  durationMs: number;
  completed: boolean;
  startedAt: number;
  endedAt?: number;
  deviceId: string;
  /** Write-epoch of the profile (spec: history ops carry it). */
  dataEpoch?: string;
  /** Soft-delete marker (tombstoned with a deleted profile, plan 2.5). */
  deleted?: boolean;
}

/** One "Продолжить просмотр" card (a progress record). */
export type ContinueItem = Progress;

/** Cursor-paginated history page; cursor = startedAt threshold (exclusive). */
export interface HistoryPage {
  events: HistoryEvent[];
  nextCursor: number | null;
}

/** Format marker for export bundles. */
export const EXPORT_FORMAT = 'omp-userdata-export';

/**
 * Syncable stores carried by export bundles (device-local stores excluded —
 * spec lines 89-91: torrserverSources/torrentSources, meta (activeProfileId,
 * cursor), outbox never leave the device).
 */
export const EXPORT_STORES: readonly string[] = Object.freeze([
  'progress',
  'history',
  'watchlist',
  'favorites',
  'ratings',
  'lists',
  'listItems',
  'prefs',
  'torrents',
  'torrentMediaLinks',
  'profiles',
]);

/** Full export bundle: one entry per syncable store. */
export interface ExportBundle {
  format: typeof EXPORT_FORMAT;
  schemaVersion: number;
  exportedAt: number;
  stores: Readonly<Record<string, readonly unknown[]>>;
}

/** Canonical, order-stable entity key for composite-keyed stores. */
export function compositeKey(parts: readonly (string | number)[]): string {
  return JSON.stringify(parts);
}

export function progressKey(p: Progress): string {
  return compositeKey([p.profileId, p.mediaType, p.tmdbId, p.season, p.episode]);
}
