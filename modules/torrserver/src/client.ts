import {
  classifyAuthFailure,
  type BasicCredentials,
} from './auth.js';
import {
  TorrServerError,
  TorrServerNetworkError,
  TorrServerTimeoutError,
} from './errors.js';
import { buildStreamUrl as buildPureStreamUrl, parseBaseUrl } from './url.js';
import { SecureTransport, type FingerprintTrustStore, type HttpTransport, type TransportRequest, type TransportResponse } from './transport.js';
import type {
  AddTorrentInput,
  SubtitleTrack,
  TorrentInfo,
  TorrentStat,
  TorrentState,
  TorrServerClient,
  TorrServerSettings,
  TorrServerStatus,
  ViewedEntry,
} from './types.js';

/** Upstream `state.TorrentStat` enum (server/torr/state/state.go). */
const STAT_STATES: readonly TorrentState[] = [
  'added',
  'getting_info',
  'preload',
  'working',
  'closed',
  'in_db',
];

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RETRIES = 2;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function asStringOrEmpty(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function badResponse(detail: string): TorrServerError {
  return new TorrServerError('BAD_RESPONSE', `TorrServer returned invalid data: ${detail}`);
}

/** Canonical lowercase hex infohash; rejects anything else before dispatch. */
export function normalizeHash(hash: string): string {
  const trimmed = hash.trim();
  if (!/^[0-9a-fA-F]{40}$/.test(trimmed)) {
    throw new TorrServerError('BAD_REQUEST', 'infohash must be 40 hexadecimal characters');
  }
  return trimmed.toLowerCase();
}

/**
 * Pure mapping: upstream torrent status object -> `TorrentStat`.
 * Fails closed on a `stat` value outside the known 0..5 enum (an absent
 * `stat` defaults to `added`; a present-but-unknown value is a protocol
 * violation and must not be silently guessed).
 */
export function mapTorrentStat(raw: unknown): TorrentStat {
  if (!isPlainObject(raw)) {
    throw badResponse('expected a torrent status object');
  }
  const stateValue = asNumber(raw['stat']);
  let state: TorrentState;
  if (stateValue === undefined) {
    state = 'added';
  } else if (!Number.isInteger(stateValue) || stateValue < 0 || stateValue >= STAT_STATES.length) {
    throw badResponse(`unknown torrent state ${String(raw['stat'])}`);
  } else {
    state = STAT_STATES[stateValue] as TorrentState;
  }
  return {
    state,
    downloadSpeedBps: asNumber(raw['download_speed']) ?? 0,
    uploadSpeedBps: asNumber(raw['upload_speed']) ?? 0,
    totalPeers: asNumber(raw['total_peers']) ?? 0,
    connectedSeeders: asNumber(raw['connected_seeders']) ?? 0,
    bytesRead: asNumber(raw['bytes_read']) ?? 0,
    bytesWritten: asNumber(raw['bytes_written']) ?? 0,
  };
}

/** Pure mapping: upstream `file_stats[]` entry -> `TorrentFileInfo`. */
export function mapTorrentFileInfo(raw: unknown): { fileIndex: number; path: string; sizeBytes: number } {
  if (!isPlainObject(raw)) {
    throw badResponse('expected a torrent file entry');
  }
  return {
    fileIndex: asNumber(raw['id']) ?? 0,
    path: asStringOrEmpty(raw['path']),
    sizeBytes: asNumber(raw['length']) ?? 0,
  };
}

/**
 * Pure mapping: upstream `state.TorrentStatus` -> `TorrentInfo`.
 * Only known fields are copied; upstream field names never leak.
 */
export function mapTorrentStatus(raw: unknown): TorrentInfo {
  if (!isPlainObject(raw)) {
    throw badResponse('expected a torrent status object');
  }
  const hash = asNonEmptyString(raw['hash']);
  if (hash === undefined) {
    throw badResponse('torrent status without hash');
  }
  const sizeBytes = asNumber(raw['torrent_size']) ?? 0;
  const loadedBytes = asNumber(raw['loaded_size']);
  const fileStats = Array.isArray(raw['file_stats']) ? raw['file_stats'] : [];

  const info: TorrentInfo = {
    hash: hash.toLowerCase(),
    title: asStringOrEmpty(raw['title']),
    sizeBytes,
    files: fileStats.map(mapTorrentFileInfo),
    stat: mapTorrentStat(raw),
  };
  const poster = asNonEmptyString(raw['poster']);
  if (poster !== undefined) {
    info.poster = poster;
  }
  const category = asNonEmptyString(raw['category']);
  if (category !== undefined) {
    info.category = category;
  }
  if (loadedBytes !== undefined) {
    info.loadedBytes = loadedBytes;
  }
  if (sizeBytes > 0 && loadedBytes !== undefined) {
    info.progress = Math.min(1, Math.max(0, loadedBytes / sizeBytes));
  }
  const addedAt = asNumber(raw['timestamp']);
  if (addedAt !== undefined) {
    info.addedAt = addedAt;
  }
  return info;
}

/** Pure mapping: upstream `settings.Viewed` entry -> `ViewedEntry`. */
export function mapViewedEntry(raw: unknown): ViewedEntry {
  if (!isPlainObject(raw)) {
    throw badResponse('expected a viewed entry');
  }
  const hash = asNonEmptyString(raw['hash']);
  if (hash === undefined) {
    throw badResponse('viewed entry without hash');
  }
  return {
    hash: hash.toLowerCase(),
    fileIndex: asNumber(raw['file_index']) ?? 0,
    timecode: asNumber(raw['timecode']) ?? 0,
  };
}

/** Pure mapping: upstream `subTrackJS` -> `SubtitleTrack`; resolves relative URLs. */
export function mapSubtitleTrack(raw: unknown, baseUrl: URL): SubtitleTrack {
  if (!isPlainObject(raw)) {
    throw badResponse('expected a subtitle track');
  }
  const track: SubtitleTrack = {
    fileIndex: asNumber(raw['index']) ?? 0,
    name: asStringOrEmpty(raw['name']),
    title: asStringOrEmpty(raw['title']),
    lang: asStringOrEmpty(raw['lang']),
    format: asStringOrEmpty(raw['format']),
  };
  const url = asNonEmptyString(raw['url']);
  if (url !== undefined) {
    try {
      track.url = new URL(url, baseUrl).toString();
    } catch {
      throw badResponse('subtitle track URL is not resolvable');
    }
  }
  return track;
}

/** Pure mapping: upstream settings blob -> minimal `TorrServerSettings`. */
export function mapSettings(raw: unknown): TorrServerSettings {
  if (!isPlainObject(raw)) {
    throw badResponse('expected a settings object');
  }
  const friendlyName = asNonEmptyString(raw['friendlyName']);
  return friendlyName !== undefined ? { friendlyName } : {};
}

function parseJsonBody(res: TransportResponse): unknown {
  try {
    return JSON.parse(res.body);
  } catch {
    throw badResponse('invalid JSON body');
  }
}

function toTorrServerError(error: unknown): TorrServerError {
  if (error instanceof TorrServerError) {
    return error;
  }
  return new TorrServerNetworkError('TorrServer transport failure', { cause: error });
}

function isRetryable(error: TorrServerError): boolean {
  return (
    error.code === 'NETWORK' ||
    error.code === 'TIMEOUT' ||
    error.code === 'SERVER_ERROR'
  );
}

export interface TorrServerApiClientOptions {
  transport: HttpTransport;
  /** TorrServer base URL (normalized; default http port 8090 applied). */
  baseUrl: string;
  /** Basic credentials; the loopback/LAN transport policy still applies. */
  credentials?: BasicCredentials | null;
  /** Confirmed self-signed fingerprints (see FingerprintTrustStore). */
  trust?: FingerprintTrustStore;
  /** Per-attempt timeout in ms; default 10000. */
  timeoutMs?: number;
  /** Retries for NETWORK/TIMEOUT/SERVER_ERROR; default 2. */
  maxRetries?: number;
}

/**
 * TorrServer API client (Plan 1, task 1.2).
 *
 * - every request goes through `SecureTransport` (URL validation, TLS/credential
 *   policy, redirect policy from task 1.1);
 * - responses are mapped into OMP types by pure functions above — no upstream
 *   field leaks into the UI;
 * - 5xx/NETWORK/TIMEOUT are retried up to `maxRetries`; 401/404/4xx are not;
 * - error messages never echo upstream bodies (they may embed request data).
 */
export class TorrServerApiClient implements TorrServerClient {
  private readonly secure: SecureTransport;
  private readonly baseUrl: URL;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;

  constructor(opts: TorrServerApiClientOptions) {
    this.baseUrl = parseBaseUrl(opts.baseUrl);
    this.secure = new SecureTransport({
      transport: opts.transport,
      credentials: opts.credentials ?? null,
      trust: opts.trust,
    });
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = opts.maxRetries ?? DEFAULT_MAX_RETRIES;
  }

  async ping(): Promise<TorrServerStatus> {
    const res = await this.request('GET', '/echo');
    const version = res.body.trim();
    if (version === '') {
      throw badResponse('empty /echo response');
    }
    return { version };
  }

  async getSettings(): Promise<TorrServerSettings> {
    const res = await this.request('POST', '/settings', { action: 'get' });
    return mapSettings(parseJsonBody(res));
  }

  async listTorrents(): Promise<TorrentInfo[]> {
    const res = await this.request('POST', '/torrents', { action: 'list' });
    const raw = parseJsonBody(res);
    if (!Array.isArray(raw)) {
      throw badResponse('expected an array of torrents');
    }
    return raw.map(mapTorrentStatus);
  }

  async getTorrent(hash: string): Promise<TorrentInfo> {
    const res = await this.request('POST', '/torrents', {
      action: 'get',
      hash: normalizeHash(hash),
    });
    return mapTorrentStatus(parseJsonBody(res));
  }

  async hasTorrent(hash: string): Promise<boolean> {
    try {
      await this.getTorrent(hash);
      return true;
    } catch (error) {
      if (error instanceof TorrServerError && error.code === 'NOT_FOUND') {
        return false;
      }
      throw error;
    }
  }

  async addTorrent(input: AddTorrentInput): Promise<TorrentInfo> {
    if (input.link === undefined || input.link === '') {
      // v1: .torrent file upload needs a binary-capable transport (task 1.2 ruling).
      throw new TorrServerError(
        'BAD_REQUEST',
        'addTorrent requires a non-empty link; file upload is not supported in v1',
      );
    }
    const body: Record<string, unknown> = { action: 'add', link: input.link };
    if (input.title !== undefined) {
      body['title'] = input.title;
    }
    if (input.poster !== undefined) {
      body['poster'] = input.poster;
    }
    if (input.category !== undefined) {
      body['category'] = input.category;
    }
    const res = await this.request('POST', '/torrents', body);
    return mapTorrentStatus(parseJsonBody(res));
  }

  async removeTorrent(hash: string): Promise<void> {
    await this.request('POST', '/torrents', { action: 'rem', hash: normalizeHash(hash) });
  }

  async dropTorrent(hash: string): Promise<void> {
    await this.request('POST', '/torrents', { action: 'drop', hash: normalizeHash(hash) });
  }

  async getStat(hash: string): Promise<TorrentStat> {
    const res = await this.request('POST', '/torrents', {
      action: 'get',
      hash: normalizeHash(hash),
    });
    return mapTorrentStat(parseJsonBody(res));
  }

  buildStreamUrl(hash: string, fileIndex: number): string {
    return buildPureStreamUrl(this.baseUrl.toString(), normalizeHash(hash), fileIndex);
  }

  async getViewed(): Promise<ViewedEntry[]> {
    const res = await this.request('POST', '/viewed', { action: 'list' });
    const raw = parseJsonBody(res);
    if (!Array.isArray(raw)) {
      throw badResponse('expected an array of viewed entries');
    }
    return raw.map(mapViewedEntry);
  }

  async setViewed(e: { hash: string; fileIndex: number; timecode: number }): Promise<void> {
    await this.request('POST', '/viewed', {
      action: 'set',
      hash: normalizeHash(e.hash),
      file_index: e.fileIndex,
      timecode: e.timecode,
    });
  }

  async getSubtitles(hash: string, fileIndex: number): Promise<SubtitleTrack[]> {
    if (!Number.isInteger(fileIndex) || fileIndex < 0) {
      throw new TorrServerError('BAD_REQUEST', 'fileIndex must be a non-negative integer');
    }
    const res = await this.request(
      'GET',
      `/subs/${encodeURIComponent(normalizeHash(hash))}/${fileIndex}`,
    );
    const raw = parseJsonBody(res);
    if (!Array.isArray(raw)) {
      throw badResponse('expected an array of subtitle tracks');
    }
    return raw.map((item) => mapSubtitleTrack(item, this.baseUrl));
  }

  private async request(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ): Promise<TransportResponse> {
    const url = new URL(path, this.baseUrl).toString();
    const headers: Record<string, string> = {};
    let payload: string | undefined;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const req: TransportRequest = { method, url, headers, body: payload };

    let lastError: TorrServerError | undefined;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      try {
        const res = await this.withTimeout(() => this.secure.request(req), this.timeoutMs);
        if (res.status >= 500) {
          lastError = new TorrServerError(
            'SERVER_ERROR',
            `TorrServer returned HTTP ${res.status}`,
          );
          continue;
        }
        return this.classifyStatus(res);
      } catch (error) {
        const mapped = toTorrServerError(error);
        if (isRetryable(mapped) && attempt < this.maxRetries) {
          lastError = mapped;
          continue;
        }
        throw mapped;
      }
    }
    throw lastError ?? new TorrServerError('SERVER_ERROR', 'TorrServer request failed');
  }

  private classifyStatus(res: TransportResponse): TransportResponse {
    const status = res.status;
    if (status >= 200 && status < 300) {
      return res;
    }
    if (status === 401) {
      classifyAuthFailure(status);
    }
    if (status === 404) {
      throw new TorrServerError('NOT_FOUND', 'TorrServer resource not found (404)');
    }
    if (status >= 400 && status < 500) {
      throw new TorrServerError('BAD_REQUEST', `TorrServer rejected the request (HTTP ${status})`);
    }
    throw badResponse(`unexpected status ${status}`);
  }

  private withTimeout<T>(run: () => Promise<T>, ms: number): Promise<T> {
    if (ms <= 0) {
      return run();
    }
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new TorrServerTimeoutError(`TorrServer request timed out after ${ms}ms`));
      }, ms);
      run().then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error: unknown) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  }
}
