// Favorites store (plan Task 1, spec 2026-12-29-mobile-catalog-extension):
// local records keyed by `kind:id`, persisted as one JSON array under
// STORAGE_KEY. In-memory cache seeded by initFavorites (idempotent);
// toggleFavorite is the single mutation seam (add if key absent, remove if
// present) and notifies subscribers so the «Моё» tab re-renders. Records carry
// display fields next to the key so «Моё» paints offline without TMDB.
// ADR-023 hygiene: storage errors are swallowed and logged as a tag only
// (errorTag) - never the upstream message or payload.
//
// CodeRabbit PR #94 (Major): a failed preload read must never erase saved
// favorites. When the favorites key's read fails (thrown) or the adapter
// marks it failed (AppStorage.preFailures - a degraded null is NOT proof of
// an empty list), the store stays unhydrated: toggles keep working in memory
// but persistence is deferred until a trusted lazy re-read hydrates the
// store, so an empty seed can never overwrite the saved list.
//
// Greptile PR #94 (P1): the adapter's failed mark was session-permanent, so
// a recovered storage never re-hydrated and favorites silently stopped
// saving. hydrateIfTrusted now kicks AppStorage.retryRead for a marked key
// and hydrates when the read lands trusted; toggles made during the failure
// window are kept as pending deltas (pendingAdds / pendingRemovals) and
// merged over the saved list on hydrate, so nothing is lost either way.
//
// StorageLike is reused from backendAuth.ts (same shape as
// apps/client/src/settings/settings.ts; mobile stays self-contained, no
// cross-app runtime imports - MediaKind below is type-only, same pattern as
// data/tmdb-details.ts).

import type { MediaKind } from '../../../client/src/tmdb/catalog';
import type { AppStorage } from '../data/app-storage';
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
// CodeRabbit PR #94: false while the seed came from a failed/untrusted preload
// (or no trusted read has happened yet) - toggles mutate memory only until a
// trusted read hydrates the store, so an empty seed never overwrites the list.
let hydrated = true;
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

// Greptile PR #94 (P1): every state change (toggle, recovered hydrate) must
// reach subscribers, so screens never keep a stale snapshot after recovery.
// One broken listener must not block the others.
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
    storage.setItem(STORAGE_KEY, JSON.stringify(favorites));
  } catch (error) {
    warnFailure('persist failed', error);
  }
}

// CodeRabbit PR #94: the adapter's optional preFailures marks keys whose
// preload read failed; for those, getItem returning null is NOT proof of an
// empty list. StorageLike-only callers (no preFailures) are trusted as-is.
function preloadFailed(source: StorageLike): boolean {
  return (source as AppStorage).preFailures?.(STORAGE_KEY) === true;
}

// Lazy re-read of a failed preload (PR #94): hydrate on the next access once
// the read is trusted again; while it fails the store stays unhydrated and
// persistence stays deferred.
//
// Greptile PR #94 (P1): toggles made during the failure window are recorded
// as deltas against the empty in-memory seed (pendingAdds / pendingRemovals)
// and merged over the saved list on hydrate - added keys appended, removed
// keys excluded - so a recovery never loses them. applyHydrated persists the
// merged list immediately: once the read is trusted, it is the stored list.
const pendingAdds: FavoriteRecord[] = [];
const pendingRemovals = new Set<string>();

function applyHydrated(raw: string | null): void {
  const records = parseStored(raw);
  for (const key of pendingRemovals) {
    const index = records.findIndex((fav) => fav.key === key);
    if (index !== -1) records.splice(index, 1);
  }
  for (const record of pendingAdds) {
    if (!records.some((fav) => fav.key === record.key)) records.push({ ...record });
  }
  favorites = records;
  hydrated = true;
  pendingAdds.length = 0;
  pendingRemovals.clear();
  persist();
  // Greptile PR #94 (P1): the restored list must reach subscribers, otherwise
  // screens keep the stale empty snapshot («Пока пусто») after recovery.
  notifyListeners();
}

function hydrateIfTrusted(): void {
  if (hydrated || storage === null) return;
  if (preloadFailed(storage)) {
    // Greptile PR #94: ask the adapter for a fresh async re-read of the
    // marked key and hydrate once it lands trusted. Fire-and-forget: while
    // the read is in flight (or keeps failing) the store stays unhydrated
    // and persistence stays deferred. Adapters without retryRead keep the
    // old defer-forever behavior.
    const retryRead = (storage as AppStorage).retryRead;
    if (!retryRead) return;
    void retryRead(STORAGE_KEY).then((raw) => {
      if (hydrated || storage === null) return;
      if (preloadFailed(storage)) return; // retry failed: mark stays, defer
      applyHydrated(raw);
    });
    return;
  }
  try {
    applyHydrated(storage.getItem(STORAGE_KEY));
  } catch (error) {
    warnFailure('lazy load failed', error);
  }
}

export async function initFavorites(source: StorageLike): Promise<void> {
  storage = source;
  let raw: string | null = null;
  let failed = false;
  try {
    raw = source.getItem(STORAGE_KEY);
  } catch (error) {
    failed = true;
    warnFailure('load failed', error);
  }
  // Idempotent: repeated calls simply re-seed from storage (no duplicates,
  // since the cache is replaced, not merged). A failed preload (thrown read
  // or adapter-marked failure) seeds nothing and defers persistence instead
  // (PR #94): an empty seed must never become the stored list.
  if (failed || preloadFailed(source)) {
    hydrated = false;
    return;
  }
  favorites = parseStored(raw);
  hydrated = true;
}

export function getFavorites(): FavoriteRecord[] {
  hydrateIfTrusted();
  // Snapshot copy: [] before init, callers cannot mutate the cache.
  return favorites.slice();
}

export function toggleFavorite(record: FavoriteRecord): void {
  hydrateIfTrusted();
  const index = favorites.findIndex((fav) => fav.key === record.key);
  if (index === -1) {
    favorites.push({ ...record });
    // Greptile PR #94: remember the delta while unhydrated so hydrate merges
    // it over the saved list instead of losing it with the empty seed.
    if (!hydrated) {
      pendingAdds.push({ ...record });
      pendingRemovals.delete(record.key);
    }
  } else {
    favorites.splice(index, 1);
    if (!hydrated) {
      const addIndex = pendingAdds.findIndex((fav) => fav.key === record.key);
      if (addIndex !== -1) pendingAdds.splice(addIndex, 1);
      pendingRemovals.add(record.key);
    }
  }
  // Defer persistence while unhydrated (PR #94): never write an empty/untrusted
  // seed over the saved list; a trusted lazy read hydrates first when possible.
  if (hydrated) persist();
  notifyListeners();
}

/** Remove one favorite by key («×» on an «Избранное» card). Mirrors the
 * remove branch of toggleFavorite, including the unhydrated pending delta. */
export function removeFavorite(key: string): void {
  hydrateIfTrusted();
  const index = favorites.findIndex((fav) => fav.key === key);
  if (!hydrated) {
    const addIndex = pendingAdds.findIndex((fav) => fav.key === key);
    if (addIndex !== -1) pendingAdds.splice(addIndex, 1);
    pendingRemovals.add(key);
  }
  // Absent from the visible list: nothing to redraw (unhydrated case only
  // records the pending delta for the saved list).
  if (index === -1) return;
  favorites.splice(index, 1);
  if (hydrated) persist();
  notifyListeners();
}

export function subscribeFavorites(callback: () => void): () => void {
  listeners.add(callback);
  return () => {
    listeners.delete(callback);
  };
}