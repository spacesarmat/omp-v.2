// Favorites store (plan Task 1, spec 2026-12-29-mobile-catalog-extension):
// local records keyed by `kind:id`, persisted as one JSON array under
// STORAGE_KEY. In-memory cache seeded by initFavorites (idempotent);
// toggleFavorite is the single mutation seam (add if key absent, remove if
// present) and notifies subscribers so the «Моё» tab re-renders. Records carry
// display fields next to the key so «Моё» paints offline without TMDB.
// ADR-023 hygiene: storage errors are swallowed and logged as a tag only
// (errorTag) - never the upstream message or payload.
//
// StorageLike is reused from backendAuth.ts (same shape as
// apps/client/src/settings/settings.ts; mobile stays self-contained, no
// cross-app runtime imports - MediaKind below is type-only, same pattern as
// data/tmdb-details.ts).

import type { MediaKind } from '../../../client/src/tmdb/catalog';
import type { StorageLike } from './backendAuth';
import { errorTag } from './errorTag';

export interface FavoriteRecord {
  key: string;
  kind: MediaKind;
  id: number;
  title: string;
  poster: string | null;
  year: string;
  rating: string;
}

export const STORAGE_KEY = 'omp.favorites.v1';

let storage: StorageLike | null = null;
let favorites: FavoriteRecord[] = [];
const listeners = new Set<() => void>();

function warnFailure(context: string, error?: unknown): void {
  console.warn('[omp] favorites ' + context + ':', errorTag(error));
}

function isFavoriteRecord(value: unknown): value is FavoriteRecord {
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
    typeof rec.rating === 'string'
  );
}

// Defensive parse: unknown/corrupt payloads degrade to empty (or to the valid
// subset), duplicate keys collapse to the first occurrence.
function parseStored(raw: string | null): FavoriteRecord[] {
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
  const records: FavoriteRecord[] = [];
  for (const entry of parsed) {
    if (!isFavoriteRecord(entry) || seen.has(entry.key)) continue;
    seen.add(entry.key);
    records.push({
      key: entry.key,
      kind: entry.kind,
      id: entry.id,
      title: entry.title,
      poster: entry.poster,
      year: entry.year,
      rating: entry.rating,
    });
  }
  return records;
}

function persist(): void {
  if (storage === null) return;
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(favorites));
  } catch (error) {
    warnFailure('persist failed', error);
  }
}

export async function initFavorites(source: StorageLike): Promise<void> {
  storage = source;
  let raw: string | null = null;
  try {
    raw = source.getItem(STORAGE_KEY);
  } catch (error) {
    warnFailure('load failed', error);
  }
  // Idempotent: repeated calls simply re-seed from storage (no duplicates,
  // since the cache is replaced, not merged).
  favorites = parseStored(raw);
}

export function getFavorites(): FavoriteRecord[] {
  // Snapshot copy: [] before init, callers cannot mutate the cache.
  return favorites.slice();
}

export function toggleFavorite(record: FavoriteRecord): void {
  const index = favorites.findIndex((fav) => fav.key === record.key);
  if (index === -1) {
    favorites.push({ ...record });
  } else {
    favorites.splice(index, 1);
  }
  persist();
  for (const listener of listeners) {
    // One broken listener must not block the others.
    try {
      listener();
    } catch (error) {
      warnFailure('listener failed', error);
    }
  }
}

export function subscribeFavorites(callback: () => void): () => void {
  listeners.add(callback);
  return () => {
    listeners.delete(callback);
  };
}