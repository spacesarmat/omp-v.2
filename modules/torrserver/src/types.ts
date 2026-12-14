/**
 * TorrServer domain types (Plan 1, task 1.2).
 *
 * These are OMP's OWN types. Upstream TorrServer JSON (`state.TorrentStatus`,
 * `settings.Viewed`, etc.) is mapped into them by pure functions in `client.ts`
 * so that no upstream field name or shape leaks into the UI.
 */

/** Result of `GET /echo` — the server is alive and reports its version. */
export interface TorrServerStatus {
  version: string;
}

/**
 * Mapped subset of TorrServer settings (`POST /settings {action:'get'}`).
 * Only fields OMP actually consumes are mapped; the upstream object is large
 * and its remaining fields are intentionally dropped.
 */
export interface TorrServerSettings {
  friendlyName?: string;
}

/** Torrent lifecycle state, mapped from the upstream `stat` enum (0..5). */
export type TorrentState =
  | 'added'
  | 'getting_info'
  | 'preload'
  | 'working'
  | 'closed'
  | 'in_db';

/** A single file inside a torrent, mapped from upstream `file_stats[]`. */
export interface TorrentFileInfo {
  /** File index used by `/stream?index=` and `/play/{hash}/{id}`. */
  fileIndex: number;
  path: string;
  sizeBytes: number;
}

/** Live transfer statistics, mapped from the upstream status object. */
export interface TorrentStat {
  state: TorrentState;
  downloadSpeedBps: number;
  uploadSpeedBps: number;
  totalPeers: number;
  connectedSeeders: number;
  bytesRead: number;
  bytesWritten: number;
}

/** A torrent, mapped from upstream `state.TorrentStatus`. */
export interface TorrentInfo {
  /** Canonical lowercase hex infohash. */
  hash: string;
  title: string;
  poster?: string;
  category?: string;
  sizeBytes: number;
  loadedBytes?: number;
  /** 0..1 completion ratio; undefined when size is unknown. */
  progress?: number;
  files: TorrentFileInfo[];
  stat: TorrentStat;
  addedAt?: number;
}

/** A resume entry, mapped from upstream `settings.Viewed` (`POST /viewed`). */
export interface ViewedEntry {
  hash: string;
  fileIndex: number;
  timecode: number;
}

/** An external subtitle track from `GET /subs/{hash}/{id}`. */
export interface SubtitleTrack {
  fileIndex: number;
  name: string;
  title: string;
  lang: string;
  format: string;
  /** Absolute URL (relative `url` values are resolved against the base URL). */
  url?: string;
}

/** Input for `addTorrent`. v1 supports link-based adds only (see task 1.2). */
export interface AddTorrentInput {
  link?: string;
  /** Reserved: .torrent file upload requires a binary-capable transport (v2). */
  file?: Blob;
  title?: string;
  poster?: string;
  category?: string;
}

/**
 * Client surface for a TorrServer instance (Plan 1 interface).
 * Implemented by `TorrServerApiClient` over an injectable `HttpTransport`.
 */
export interface TorrServerClient {
  /** `GET /echo` */
  ping(): Promise<TorrServerStatus>;
  /** `POST /settings {action:'get'}` */
  getSettings(): Promise<TorrServerSettings>;
  /** `POST /torrents {action:'list'}` */
  listTorrents(): Promise<TorrentInfo[]>;
  /** `POST /torrents {action:'get', hash}` */
  getTorrent(hash: string): Promise<TorrentInfo>;
  /** get; not found -> false (never throws on 404) */
  hasTorrent(hash: string): Promise<boolean>;
  /** `POST /torrents {action:'add', link, ...}` */
  addTorrent(input: AddTorrentInput): Promise<TorrentInfo>;
  /** `POST /torrents {action:'rem', hash}` */
  removeTorrent(hash: string): Promise<void>;
  /** `POST /torrents {action:'drop', hash}` */
  dropTorrent(hash: string): Promise<void>;
  /** Per-torrent stats via `POST /torrents {action:'get', hash}` (see task 1.2 ruling). */
  getStat(hash: string): Promise<TorrentStat>;
  /** Pure: builds `/stream?link&index&play` without a request. */
  buildStreamUrl(hash: string, fileIndex: number): string;
  /** `POST /viewed {action:'list'}` */
  getViewed(): Promise<ViewedEntry[]>;
  /** `POST /viewed {action:'set', hash, file_index, timecode}` */
  setViewed(e: { hash: string; fileIndex: number; timecode: number }): Promise<void>;
  /** `GET /subs/{hash}/{id}` */
  getSubtitles(hash: string, fileIndex: number): Promise<SubtitleTrack[]>;
}
