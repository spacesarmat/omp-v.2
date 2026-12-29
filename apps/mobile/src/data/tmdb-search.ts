// Title search for the mobile catalog («Поиск и фильтры» sheet, owner
// 2026-12-29): /search/movie, /search/tv (films/series modes) and
// /search/multi (trending mode) pages via the shared client; same mapping
// (mapChip) and page rules as tmdb-discover.
import { mapChip } from '../../../client/src/tmdb/catalog';
import type { Chip, MediaKind } from '../../../client/src/tmdb/catalog';
import type { TmdbClient } from '../../../client/src/tmdb/client';
import { TRENDING_MAX_PAGES, TRENDING_PAGE_SIZE } from './tmdb-trending';
import { withGenreIds } from './chip-genres';

export async function fetchSearchPage(
  client: TmdbClient,
  kind: MediaKind,
  query: string,
  page: number,
): Promise<{ chips: Chip[]; hasMore: boolean }> {
  const path = kind === 'movie' ? '/search/movie' : '/search/tv';
  const res = await client.get(path, { query, page, include_adult: 'false' });
  const list = res.results || [];
  const chips: Chip[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (item === undefined) {
      continue;
    }
    chips.push(withGenreIds(mapChip(item, kind, 'ru'), item));
  }
  return {
    chips,
    hasMore: page < TRENDING_MAX_PAGES && list.length >= TRENDING_PAGE_SIZE,
  };
}

/** Mixed movie+tv search for the «В тренде» mode; person results are skipped
 * (the catalog grid only renders titles). */
export async function fetchSearchMultiPage(
  client: TmdbClient,
  query: string,
  page: number,
): Promise<{ chips: Chip[]; hasMore: boolean }> {
  const res = await client.get('/search/multi', {
    query,
    page,
    include_adult: 'false',
  });
  const list = res.results || [];
  const chips: Chip[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (item === undefined) {
      continue;
    }
    const mediaType = (item as unknown as { media_type?: unknown }).media_type;
    if (mediaType !== 'movie' && mediaType !== 'tv') {
      continue;
    }
    chips.push(withGenreIds(mapChip(item, mediaType, 'ru'), item));
  }
  return {
    chips,
    hasMore: page < TRENDING_MAX_PAGES && list.length >= TRENDING_PAGE_SIZE,
  };
}
