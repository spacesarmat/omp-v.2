// TMDB collection page (owner 2026-12-30: «коллекции» как на TMDB,
// /collection/{id}). The movie detail body carries belongs_to_collection (id,
// name, poster_path) - parsed in tmdb-details.ts as DetailCollection; this
// module maps the full /collection/{id} response (name, overview, poster,
// backdrop, parts) into CollectionDetail. Mobile-only mapping - apps/client
// core stays untouched (same pattern as tmdb-person.ts): parts go through the
// shared mapChip (kind 'movie', parts are always movies), deduped by chip key
// and sorted by release date ascending (TMDB collection order: oldest first,
// unreleased/undated last). The screen can re-sort with sortCollectionParts
// (date or rating) without re-fetching.
import { mapChip } from '../../../client/src/tmdb/catalog';
import type { Chip } from '../../../client/src/tmdb/catalog';
import type { TmdbClient, TmdbItem } from '../../../client/src/tmdb/client';
import { detailImageUrl } from './tmdb-details';

export interface CollectionDetail {
  id: number;
  name: string;
  /** '' when TMDB has no overview (ru or en empty). */
  overview: string;
  /** w342 portrait poster; null when poster_path is absent. */
  poster: string | null;
  /** w780 landscape backdrop; null when backdrop_path is absent. */
  backdrop: string | null;
  /** Part movies, oldest première first, deduped by chip key. */
  parts: Chip[];
}

export type CollectionSort = 'date' | 'rating';

function ratingValue(rating: string): number {
  const value = Number.parseFloat(rating);
  return Number.isFinite(value) ? value : -1;
}

function compareDate(a: Chip, b: Chip): number {
  if (a.rawDate === b.rawDate) return 0;
  if (a.rawDate === '') return 1;
  if (b.rawDate === '') return -1;
  return a.rawDate < b.rawDate ? -1 : 1;
}

/** Sorted copy of the collection parts. 'date': oldest première first,
 * undated last (TMDB order). 'rating': highest rating first, unrated last;
 * ties keep the date order. */
export function sortCollectionParts(parts: Chip[], sort: CollectionSort): Chip[] {
  const sorted = parts.slice();
  if (sort === 'rating') {
    sorted.sort((a, b) => {
      const diff = ratingValue(b.rating) - ratingValue(a.rating);
      return diff !== 0 ? diff : compareDate(a, b);
    });
  } else {
    sorted.sort(compareDate);
  }
  return sorted;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function mapCollection(raw: unknown, id: number): CollectionDetail {
  const root: Record<string, unknown> = isRecord(raw) ? raw : {};
  const name = nonEmptyString(root.name) ?? '-';
  const list = Array.isArray(root.parts) ? root.parts : [];
  const parts: Chip[] = [];
  const seen: Record<string, boolean> = {};
  for (const entry of list) {
    if (!isRecord(entry)) continue;
    const partId = finiteNumber(entry.id);
    if (partId === null) continue;
    const key = 'movie:' + partId;
    if (seen[key] === true) continue;
    seen[key] = true;
    parts.push(mapChip(entry as unknown as TmdbItem, 'movie', 'ru'));
  }
  return {
    id,
    name,
    overview: nonEmptyString(root.overview) ?? '',
    poster: detailImageUrl(nonEmptyString(root.poster_path), 'w342'),
    backdrop: detailImageUrl(nonEmptyString(root.backdrop_path), 'w780'),
    parts: sortCollectionParts(parts, 'date'),
  };
}

export interface CollectionResult {
  detail: CollectionDetail;
  stale: boolean;
}

export async function fetchCollection(
  client: TmdbClient,
  id: number,
): Promise<CollectionResult> {
  // client.get returns the parsed JSON typed as TmdbResult; the collection
  // body does not match that shape, so it is re-guarded in mapCollection.
  const raw = (await client.get('/collection/' + String(id))) as unknown;
  return {
    detail: mapCollection(raw, id),
    stale: (raw as { stale?: boolean } | null)?.stale === true,
  };
}
