// Watch history store (owner 2026-12-30): local «Продолжить» records, keyed by
// `kind:id`, persisted as one JSON array under STORAGE_KEY. A record is written
// only after a successful handoff (added to TorrServer) and carries the same
// display fields as FavoriteRecord, so the «Моё» tab paints offline without
// TMDB. The newest watch is first; repeats move the record to the front; the
// list is capped at HISTORY_LIMIT. ADR-023 hygiene: storage errors are
// swallowed and logged as a tag only (errorTag) - never upstream payloads.
//
// Greptile PR #95 (P1): a failed preload read must never erase saved history.
// When the history key's read fails (thrown) or the adapter marks it failed
// (AppStorage.preFailures - a degraded null is NOT proof of an empty list),
// the store stays unhydrated: changes keep working in memory but persistence
// is deferred until a trusted lazy re-read hydrates the store. Changes made
// during the failure window are kept as pending deltas (adds / removals /
// clear) and merged over the saved list on hydrate (same pattern as
// services/favorites.ts, PR #94).
import type { MediaKind } from '../../../client/src/tmdb/catalog';
import type { AppStorage } from '../data/app-storage';
import type { StorageLike } from './backendAuth';
import { errorTag } from './errorTag';

export interface HistoryRecord {
  key: string;
  kind: MediaKind;
  id: number;
  title: string;
  poster: string | null;
  year: string;
  rating: string;
  /** Epoch ms of the last successful handoff. */
  watchedAt: number;
}

export type HistoryInput = Omit<HistoryRecord, 'watchedAt'>;

export const STORAGE_KEY = 'omp.history.v1';
export const HISTORY_LIMIT = 30;

let storage: StorageLike | null = null;
let items: HistoryRecord[] = [];
// False while the seed came from a failed/untrusted preload (or no trusted
// read has happened yet): writes mutate memory only until a trusted read
// hydrates the store, so an empty seed never overwrites the saved list.
let loaded = true;
const listeners = new Set<() => void>();
// Changes made while unhydrated, applied over the saved list on hydrate.
const pendingAdds: HistoryRecord[] = [];
const pendingRemovals = new Set<string>();
let pendingClear = false;
// At most one lazy retryRead at a time: a stale failed retry resolving after a
// newer successful read must not hydrate an empty list over saved history
// (CodeRabbit PR #95).
let retryInFlight = false;

function warnFailure(context: string, error?: unknown): void {
  console.warn('[omp] history ' + context + ':', errorTag(error));
}

function isHistoryRecord(value: unknown): value is HistoryRecord {
  if (typeof value !== 'object' || value === null) return false;
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.key === 'string' &&
    rec.key !== '' &&
    (rec.kind === 'movie' || rec.kind === 'tv') &&
    typeof rec.id === 'number' &&
    Number.isFinite(rec.id) &&
    typeof rec.title === 'string' &&
    (typeof rec.poster === 'string' || rec.poster === null) &&
    typeof rec.year === 'string' &&
    typeof rec.rating === 'string' &&
    typeof rec.watchedAt === 'number' &&
    Number.isFinite(rec.watchedAt)
  );
}

// Defensive parse: unknown/corrupt payloads degrade to empty (or to the valid
// subset), duplicate keys collapse to the first occurrence (the newest).
function parseStored(raw: string | null): HistoryRecord[] {
  if (raw === null || raw === '') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    warnFailure('load failed', error);
    return [];
  }
  if (!Array.isArray(parsed)) {
    warnFailure('load: bad payload');
    return [];
  }
  const seen = new Set<string>();
  const records: HistoryRecord[] = [];
  for (const entry of parsed) {
    if (!isHistoryRecord(entry) || seen.has(entry.key)) continue;
    seen.add(entry.key);
    records.push({
      key: entry.key,
      kind: entry.kind,
      id: entry.id,
      title: entry.title,
      poster: entry.poster,
      year: entry.year,
      rating: entry.rating,
      watchedAt: entry.watchedAt,
    });
  }
  return records.slice(0, HISTORY_LIMIT);
}

function notifyListeners(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch (error) {
      warnFailure('listener failed', error);
    }
  }
}

function persist(): void {
  if (storage === null) return;
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(items));
  } catch (error) {
    warnFailure('persist failed', error);
  }
}

// The adapter's optional preFailures marks keys whose preload read failed; for
// those, getItem returning null is NOT proof of an empty list. StorageLike-only
// callers (no preFailures) are trusted as-is.
function preloadFailed(source: StorageLike): boolean {
  return (source as AppStorage).preFailures?.(STORAGE_KEY) === true;
}

function newestFirst(records: HistoryRecord[]): HistoryRecord[] {
  return records
    .slice()
    .sort((a, b) => b.watchedAt - a.watchedAt)
    .slice(0, HISTORY_LIMIT);
}

// Merge the saved list with the deltas made while the store was unhydrated:
// a pending clear wipes the saved list, removals drop keys, adds replace same
// keys and the result is newest first (capped).
function applyHydrated(raw: string | null): void {
  let records = parseStored(raw);
  if (pendingClear) records = [];
  for (const key of pendingRemovals) {
    records = records.filter((item) => item.key !== key);
  }
  for (const record of pendingAdds) {
    records = records.filter((item) => item.key !== record.key);
    records.push({ ...record });
  }
  items = newestFirst(records);
  loaded = true;
  pendingAdds.length = 0;
  pendingRemovals.clear();
  pendingClear = false;
  persist();
  notifyListeners();
}

// Lazy re-read of a failed preload: hydrate on the next access once the read
// is trusted again; while it fails the store stays unhydrated and persistence
// stays deferred.
function hydrateIfTrusted(): void {
  if (loaded || storage === null) return;
  if (preloadFailed(storage)) {
    const source = storage;
    const retryRead = (source as AppStorage).retryRead;
    if (!retryRead || retryInFlight) return;
    retryInFlight = true;
    void retryRead(STORAGE_KEY)
      .then((raw) => {
        // Still failed or no longer the active store: ignore this result.
        if (loaded || storage !== source || preloadFailed(source)) return;
        applyHydrated(raw);
      })
      .catch((error) => {
        warnFailure('retry load failed', error);
      })
      .finally(() => {
        retryInFlight = false;
      });
    return;
  }
  try {
    applyHydrated(storage.getItem(STORAGE_KEY));
  } catch (error) {
    warnFailure('lazy load failed', error);
  }
}

export async function initHistory(source: StorageLike): Promise<void> {
  storage = source;
  retryInFlight = false;
  let raw: string | null = null;
  try {
    raw = source.getItem(STORAGE_KEY);
  } catch (error) {
    loaded = false;
    warnFailure('load failed', error);
    return;
  }
  if (preloadFailed(source)) {
    loaded = false;
    return;
  }
  items = parseStored(raw);
  loaded = true;
}

export function getHistory(): HistoryRecord[] {
  hydrateIfTrusted();
  return items.slice();
}

/** Record a successful handoff: newest first, one entry per key, capped. */
export function recordWatched(record: HistoryInput): void {
  hydrateIfTrusted();
  const watchedAt = Date.now();
  const nextRecord: HistoryRecord = { ...record, watchedAt };
  items = [nextRecord, ...items.filter((item) => item.key !== record.key)].slice(0, HISTORY_LIMIT);
  if (!loaded) {
    const addIndex = pendingAdds.findIndex((item) => item.key === record.key);
    if (addIndex !== -1) pendingAdds.splice(addIndex, 1);
    pendingAdds.push(nextRecord);
    pendingRemovals.delete(record.key);
  }
  // Defer persistence while a failed preload is unresolved: never write a
  // memory-only list over the saved one.
  if (loaded) persist();
  notifyListeners();
}

/** Remove one record («×» on a «Продолжить» card). Unknown keys are a no-op. */
export function removeHistory(key: string): void {
  hydrateIfTrusted();
  const index = items.findIndex((item) => item.key === key);
  if (!loaded) {
    const addIndex = pendingAdds.findIndex((item) => item.key === key);
    if (addIndex !== -1) pendingAdds.splice(addIndex, 1);
    pendingRemovals.add(key);
  }
  if (index === -1) return;
  items = items.filter((item) => item.key !== key);
  if (loaded) persist();
  notifyListeners();
}

/** Clear the whole watch history («Очистить» + confirmation in «Моё»). */
export function clearHistory(): void {
  hydrateIfTrusted();
  if (!loaded) {
    pendingClear = true;
    pendingAdds.length = 0;
    pendingRemovals.clear();
  }
  if (items.length === 0) return;
  items = [];
  if (loaded) persist();
  notifyListeners();
}

export function subscribeHistory(callback: () => void): () => void {
  listeners.add(callback);
  return () => {
    listeners.delete(callback);
  };
}
