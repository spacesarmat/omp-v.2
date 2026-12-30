// Title search for the mobile catalog («Поиск и фильтры» sheet, owner
// 2026-12-29): /search/movie, /search/tv (films/series modes) and
// /search/multi (trending mode) pages via the shared client; same mapping
// (mapChip) and page rules as tmdb-discover.
import { mapChip } from '../../../client/src/tmdb/catalog';
import type { Chip, MediaKind } from '../../../client/src/tmdb/catalog';
import type { TmdbClient } from '../../../client/src/tmdb/client';
import { TRENDING_MAX_PAGES, TRENDING_PAGE_SIZE } from './tmdb-trending';
import { withGenreIds } from './chip-genres';

type RawItem = Parameters<typeof mapChip>[0];

// Maps raw search results to chips; kindOf returns null to skip an item.
function pageChips(
  items: (RawItem | undefined)[],
  kindOf: (item: RawItem) => MediaKind | null,
): Chip[] {
  const chips: Chip[] = [];
  for (const item of items) {
    if (item === undefined) {
      continue;
    }
    const kind = kindOf(item);
    if (kind !== null) {
      chips.push(withGenreIds(mapChip(item, kind, 'ru'), item));
    }
  }
  return chips;
}

function hasNextPage(page: number, listLength: number): boolean {
  return page < TRENDING_MAX_PAGES && listLength >= TRENDING_PAGE_SIZE;
}

export async function fetchSearchPage(
  client: TmdbClient,
  kind: MediaKind,
  query: string,
  page: number,
): Promise<{ chips: Chip[]; hasMore: boolean; stale: boolean }> {
  const path = kind === 'movie' ? '/search/movie' : '/search/tv';
  const res = await client.get(path, { query, page, include_adult: 'false' });
  const list = res.results || [];
  return {
    chips: pageChips(list, () => kind),
    hasMore: hasNextPage(page, list.length),
    stale: res.stale === true,
  };
}

/** Mixed movie+tv search for the «В тренде» mode; person results are skipped
 * (the catalog grid only renders titles). */
export async function fetchSearchMultiPage(
  client: TmdbClient,
  query: string,
  page: number,
): Promise<{ chips: Chip[]; hasMore: boolean; stale: boolean }> {
  const res = await client.get('/search/multi', {
    query,
    page,
    include_adult: 'false',
  });
  const list = res.results || [];
  return {
    chips: pageChips(list, (item) => {
      const mediaType = (item as unknown as { media_type?: unknown }).media_type;
      return mediaType === 'movie' || mediaType === 'tv' ? mediaType : null;
    }),
    hasMore: hasNextPage(page, list.length),
    stale: res.stale === true,
  };
}
