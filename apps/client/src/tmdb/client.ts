// TMDB API client (mechanics TZ «Механика каталога TMDB» 2026-12-10, §3).
// Chromium 53 baseline: no fetch(), no async/await - an XMLHttpRequest
// transport wrapped in promises. The transport is injected (TmdbTransport)
// so unit tests run without DOM; createXhrTransport() is the real one.
//
// Auth heuristic (mechanics TZ 2.3): a key starting with "eyJ" is a v4 read
// access token (JWT) and goes to the Authorization: Bearer header; anything
// else is treated as a v3 api_key query parameter. The key never enters the
// cache key (responses are key-independent), only the transport headers.
//
// Cache (mechanics TZ 3.2): memory + localStorage (StorageLike port, same
// defensive guards as settings.ts) with a 6 h TTL, keyed by path + sorted
// params + language. Unavailable storage degrades to memory-only.
// Offline fallback (owner 2026-12-30): when the transport fails with
// 'tmdb:network', an expired cached entry is served instead of rejecting, so
// the screens keep showing saved data without a network. HTTP errors (bad key,
// 404, parse) never fall back to stale data.

import type { Language, StorageLike } from '../settings/settings';

// Verified on device 2026-12-10: the API lives under the /3 path prefix
// for both auth modes - a v4 JWT works as Authorization: Bearer against
// /3 endpoints (200 on /3/configuration), and the v3 key goes as the
// api_key query parameter. Without /3 the edge answers 404 (openresty).
export const TMDB_BASE = 'https://api.themoviedb.org/3';
// Poster size w342 ≈ chip width 104 px at DPR 3+; w500 is an open question
// (mechanics TZ 7.4).
export const TMDB_IMAGE_BASE = 'https://image.tmdb.org/t/p/w342';
export const TMDB_CACHE_KEY = 'omp.tmdb.cache.v1';
export const TMDB_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
// Over-cap eviction: drop expired first, then oldest (mechanics TZ 3.2).
const TMDB_CACHE_MAX_ENTRIES = 60;

export interface TmdbItem {
  id: number;
  media_type?: string;
  title?: string;
  name?: string;
  original_title?: string;
  original_name?: string;
  release_date?: string;
  first_air_date?: string;
  vote_average?: number;
  vote_count?: number;
  popularity?: number;
  poster_path?: string | null;
  // Greptile PR #93 P2 (F5): wide backdrop for the hero frame (16:9) - the
  // portrait poster_path crops badly there.
  backdrop_path?: string | null;
}

export interface TmdbResult {
  page: number;
  results: TmdbItem[];
  /** Owner 2026-12-30: true when an expired cached entry was served because
   * the network failed; false on a fresh network response; absent on a fresh
   * cache hit. Callers use it to show the «Нет сети» notice. */
  stale?: boolean;
}

export interface TmdbGetResult {
  status: number;
  body: string;
}

export interface TmdbTransport {
  get(url: string, headers: Record<string, string>): Promise<TmdbGetResult>;
}

// Real transport: XHR (Chromium 53 has no fetch). shouldInterceptRequest on
// the native host serves image.tmdb.org from the on-device image cache
// folder; the API host is fetched directly.
export function createXhrTransport(): TmdbTransport {
  return {
    get(url: string, headers: Record<string, string>): Promise<TmdbGetResult> {
      return new Promise<TmdbGetResult>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('GET', url, true);
        // Headers are only accepted between open() and send().
        const names = Object.keys(headers);
        for (let i = 0; i < names.length; i += 1) {
          const name = names[i];
          const value = name !== undefined ? headers[name] : undefined;
          if (name !== undefined && value !== undefined) {
            xhr.setRequestHeader(name, value);
          }
        }
        xhr.onload = () => {
          resolve({ status: xhr.status, body: xhr.responseText });
        };
        xhr.onerror = () => {
          reject(new Error('tmdb:network'));
        };
        xhr.send();
      });
    },
  };
}

export function languageTag(language: Language): string {
  return language === 'ru' ? 'ru-RU' : 'en-US';
}

interface CacheEntry {
  t: number;
  d: TmdbResult;
}

function browserStorage(): StorageLike | null {
  // Same guard shape as createBrowserSettingsStore: reading the
  // localStorage getter itself can throw in restricted WebViews.
  try {
    if (typeof localStorage === 'undefined') {
      return null;
    }
    return localStorage;
  } catch (error) {
    void error;
    return null;
  }
}

export interface TmdbClient {
  get(
    path: string,
    params?: Record<string, string | number>,
  ): Promise<TmdbResult>;
  checkKey(): Promise<boolean>;
}

export interface TmdbClientOptions {
  getApiKey(): string;
  language(): Language;
  storage?: StorageLike | null;
  transport?: TmdbTransport;
  now?: () => number;
  ttlMs?: number;
}

export function createTmdbClient(opts: TmdbClientOptions): TmdbClient {
  const transport = opts.transport || createXhrTransport();
  const storage = opts.storage === undefined ? browserStorage() : opts.storage;
  const now = opts.now || defaultNow;
  const ttlMs = opts.ttlMs === undefined ? TMDB_CACHE_TTL_MS : opts.ttlMs;

  // Memory layer survives across client instances in one session; the
  // localStorage layer survives restarts.
  const memory: Record<string, CacheEntry> = {};

  // Validate a decoded cache record entry-by-entry. JSON.parse succeeding
  // does not establish the shape: a corrupted or hand-edited persisted
  // record can hold null/garbage values, and fresh() would then
  // dereference them - get() throwing synchronously before the catalog can
  // attach a rejection handler, which stops the rail-loading loop and makes
  // every reload read the same invalid entry. Malformed entries are
  // discarded as cache misses; valid neighbors are preserved (CodeRabbit
  // finding, PR #18).
  function validEntry(value: unknown): value is CacheEntry {
    if (typeof value !== 'object' || value === null) {
      return false;
    }
    const entry = value as { t?: unknown; d?: unknown };
    if (typeof entry.t !== 'number' || !Number.isFinite(entry.t)) {
      return false;
    }
    // List bodies carry `results`; detail/person/collection bodies carry a
    // numeric `id` (owner 2026-12-30: those are cached too, so they must
    // survive a reload from storage); genre lists (`/genre/*/list`) carry a
    // `genres` array (CodeRabbit PR #95: without this the detailed rows lose
    // genre names after an offline restart). Anything else is malformed.
    const data = entry.d as { results?: unknown; id?: unknown; genres?: unknown } | null;
    return (
      typeof data === 'object' &&
      data !== null &&
      (Array.isArray(data.results) ||
        typeof data.id === 'number' ||
        Array.isArray(data.genres))
    );
  }

  function sanitizeEntries(parsed: unknown): Record<string, CacheEntry> {
    const out: Record<string, CacheEntry> = {};
    if (typeof parsed !== 'object' || parsed === null) {
      return out;
    }
    const record = parsed as Record<string, unknown>;
    const keys = Object.keys(record);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (key === undefined) {
        continue;
      }
      const value = record[key];
      if (validEntry(value)) {
        out[key] = value;
      }
    }
    return out;
  }

  function readStorage(): Record<string, CacheEntry> {
    if (!storage) {
      return {};
    }
    let raw: string | null;
    try {
      raw = storage.getItem(TMDB_CACHE_KEY);
    } catch (error) {
      void error;
      return {};
    }
    if (raw === null) {
      return {};
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      return sanitizeEntries(parsed);
    } catch (error) {
      void error;
      return {};
    }
  }

  function writeStorage(entries: Record<string, CacheEntry>): void {
    if (!storage) {
      return;
    }
    try {
      storage.setItem(TMDB_CACHE_KEY, JSON.stringify(entries));
    } catch (error) {
      // Private mode / full storage: memory cache keeps working.
      void error;
    }
  }

  // Type guard so callers narrow the (possibly undefined) record entry.
  function fresh(
    entry: CacheEntry | undefined,
    at: number,
  ): entry is CacheEntry {
    return (
      entry !== undefined &&
      typeof entry.t === 'number' &&
      at - entry.t < ttlMs
    );
  }

  function readCache(cacheKey: string): TmdbResult | null {
    const at = now();
    const mem = memory[cacheKey];
    if (fresh(mem, at)) {
      return mem.d;
    }
    const stored = readStorage()[cacheKey];
    if (fresh(stored, at)) {
      memory[cacheKey] = stored;
      return stored.d;
    }
    return null;
  }

  // Expired-or-fresh entry, memory first, then storage: used only as an
  // offline fallback when the network request itself fails.
  function readStale(cacheKey: string): TmdbResult | null {
    const mem = memory[cacheKey];
    if (mem !== undefined) {
      return mem.d;
    }
    const stored = readStorage()[cacheKey];
    if (stored !== undefined) {
      memory[cacheKey] = stored;
      return stored.d;
    }
    return null;
  }

  function writeCache(cacheKey: string, data: TmdbResult): void {
    const at = now();
    memory[cacheKey] = { t: at, d: data };
    const entries = readStorage();
    entries[cacheKey] = { t: at, d: data };
    // Eviction: expired first, then oldest until under the cap.
    const keys = Object.keys(entries);
    if (keys.length > TMDB_CACHE_MAX_ENTRIES) {
      const live: Array<{ key: string; t: number }> = [];
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i];
        const entry = key !== undefined ? entries[key] : undefined;
        if (key !== undefined && entry !== undefined && at - entry.t < ttlMs) {
          live.push({ key, t: entry.t });
        }
      }
      live.sort((a, b) => a.t - b.t);
      let drop = keys.length - TMDB_CACHE_MAX_ENTRIES;
      let li = 0;
      while (li < live.length && drop > 0) {
        const item = live[li];
        li += 1;
        if (item !== undefined) {
          delete entries[item.key];
          drop -= 1;
        }
      }
      // Still over cap (everything live): drop oldest overall.
      if (Object.keys(entries).length > TMDB_CACHE_MAX_ENTRIES) {
        const all: Array<{ key: string; t: number }> = [];
        const rest = Object.keys(entries);
        for (let i = 0; i < rest.length; i += 1) {
          const key = rest[i];
          const entry = key !== undefined ? entries[key] : undefined;
          if (key !== undefined && entry !== undefined) {
            all.push({ key, t: entry.t });
          }
        }
        all.sort((a, b) => a.t - b.t);
        let ai = 0;
        const excess = all.length - TMDB_CACHE_MAX_ENTRIES;
        while (ai < excess) {
          const item = all[ai];
          ai += 1;
          if (item !== undefined) {
            delete entries[item.key];
          }
        }
      }
    }
    writeStorage(entries);
  }

  function get(
    path: string,
    params?: Record<string, string | number>,
  ): Promise<TmdbResult> {
    const key = opts.getApiKey().trim();
    if (key === '') {
      return Promise.reject(new Error('tmdb:no-key'));
    }
    // Sorted params keep the cache key stable for equal queries.
    const names = params ? Object.keys(params).sort() : [];
    let query = '?language=' + languageTag(opts.language());
    for (let i = 0; i < names.length; i += 1) {
      const name = names[i];
      const value = name !== undefined && params ? params[name] : undefined;
      if (name !== undefined && value !== undefined) {
        query += '&' + name + '=' + encodeURIComponent(String(value));
      }
    }
    const cacheKey = path + query;
    const cached = readCache(cacheKey);
    if (cached !== null) {
      return Promise.resolve(cached);
    }
    const isV4 = key.indexOf('eyJ') === 0;
    if (!isV4) {
      query += '&api_key=' + encodeURIComponent(key);
    }
    const headers: Record<string, string> = isV4
      ? { Authorization: 'Bearer ' + key }
      : {};
    return transport.get(TMDB_BASE + path + query, headers).then(
      (res) => {
        if (res.status !== 200) {
          throw new Error('tmdb:' + res.status);
        }
        let data: TmdbResult;
        try {
          data = JSON.parse(res.body) as TmdbResult;
        } catch (error) {
          void error;
          throw new Error('tmdb:parse');
        }
        writeCache(cacheKey, data);
        // Fresh network response: mark it so callers can clear a previous
        // stale notice; the stored cache copy stays marker-free.
        return { ...data, stale: false };
      },
      (error) => {
        if (error instanceof Error && error.message === 'tmdb:network') {
          const stale = readStale(cacheKey);
          if (stale !== null) {
            // Copy, never mutate the cached entry.
            return { ...stale, stale: true };
          }
        }
        throw error;
      },
    );
  }

  // Lightweight authenticated probe: /configuration answers 200 for a valid
  // key and 401/403 for a bad one (mechanics TZ 2.3). Bypasses BOTH cache
  // layers: the cache key is key-independent (path+params+language), so a
  // /configuration cached for a previous key would make checkKey report a
  // stale verdict for the new key without ever contacting TMDB (CodeRabbit
  // finding, PR #18). Catalog responses stay cached; credentials never
  // enter cache keys.
  function checkKey(): Promise<boolean> {
    const key = opts.getApiKey().trim();
    if (key === '') {
      return Promise.resolve(false);
    }
    const isV4 = key.indexOf('eyJ') === 0;
    let query = '?language=' + languageTag(opts.language());
    if (!isV4) {
      query += '&api_key=' + encodeURIComponent(key);
    }
    const headers: Record<string, string> = isV4
      ? { Authorization: 'Bearer ' + key }
      : {};
    return transport
      .get(TMDB_BASE + '/configuration' + query, headers)
      .then(
        (res) => res.status === 200,
        () => false,
      );
  }

  return { get, checkKey };
}

function defaultNow(): number {
  return Date.now();
}