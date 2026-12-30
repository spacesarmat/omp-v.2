// Watch history store (owner 2026-12-30): local «Продолжить» records, keyed by
// `kind:id`, persisted as one JSON array under STORAGE_KEY. A record is written
// only after a successful handoff (added to TorrServer) and carries the same
// display fields as FavoriteRecord, so the «Моё» tab paints offline without
// TMDB. The newest watch is first; repeats move the record to the front; the
// list is capped at HISTORY_LIMIT. ADR-023 hygiene: storage errors are
// swallowed and logged as a tag only (errorTag) - never upstream payloads.
import type { MediaKind } from '../../../client/src/tmdb/catalog';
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
// True once the persisted list was read (or storage is absent); while a
// failed preload is unresolved, new records stay in memory and are not
// written over the saved list.
let loaded = true;
const listeners = new Set<() => void>();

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

function loadFromStorage(): void {
  if (storage === null) {
    loaded = true;
    return;
  }
  try {
    items = parseStored(storage.getItem(STORAGE_KEY));
    loaded = true;
  } catch (error) {
    loaded = false;
    warnFailure('load failed', error);
  }
}

export async function initHistory(source: StorageLike): Promise<void> {
  storage = source;
  loadFromStorage();
}

export function getHistory(): HistoryRecord[] {
  if (!loaded) loadFromStorage();
  return items.slice();
}

/** Record a successful handoff: newest first, one entry per key, capped. */
export function recordWatched(record: HistoryInput): void {
  if (!loaded) loadFromStorage();
  const watchedAt = Date.now();
  const next: HistoryRecord[] = [
    { ...record, watchedAt },
    ...items.filter((item) => item.key !== record.key),
  ].slice(0, HISTORY_LIMIT);
  items = next;
  // Defer persistence while a failed preload is unresolved: never write a
  // memory-only list over the saved one.
  if (loaded) persist();
  notifyListeners();
}

/** Remove one record («×» on a «Продолжить» card). Unknown keys are a no-op. */
export function removeHistory(key: string): void {
  if (!loaded) loadFromStorage();
  const next = items.filter((item) => item.key !== key);
  if (next.length === items.length) return;
  items = next;
  if (loaded) persist();
  notifyListeners();
}

/** Clear the whole watch history («Очистить» + confirmation in «Моё»). */
export function clearHistory(): void {
  if (!loaded) loadFromStorage();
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
