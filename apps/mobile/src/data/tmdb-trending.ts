// Paged trending fetch for the mobile catalog (owner 2026-12-25: infinite
// scroll, apps/client core stays untouched). Mirrors the core fetchRailChips
// rules for /trending/all/week: skip non movie/tv media_type BEFORE the kind
// fallback (PR #18 person-dedupe rule), map via the shared mapChip.
// TmdbResult carries no total_pages, so "has more" = full page of 20; hard
// cap 25 pages (500 cards) keeps the mobile feed bounded.
import { mapChip } from '../../../client/src/tmdb/catalog';
import type { Chip } from '../../../client/src/tmdb/catalog';
import type { MediaKind } from '../../../client/src/tmdb/catalog';
import type { TmdbClient } from '../../../client/src/tmdb/client';

export const TRENDING_PAGE_SIZE = 20;
export const TRENDING_MAX_PAGES = 25;

export interface TrendingPage {
  chips: Chip[];
  hasMore: boolean;
}

export async function fetchTrendingPage(
  client: TmdbClient,
  page: number,
): Promise<TrendingPage> {
  const res = await client.get('/trending/all/week', { page });
  const list = res.results || [];
  const chips: Chip[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (item === undefined) {
      continue;
    }
    if (
      item.media_type !== undefined &&
      item.media_type !== 'movie' &&
      item.media_type !== 'tv'
    ) {
      continue;
    }
    const kind: MediaKind =
      item.media_type === 'movie' || item.media_type === 'tv'
        ? item.media_type
        : 'movie';
    chips.push(mapChip(item, kind, 'ru'));
  }
  return { chips, hasMore: page < TRENDING_MAX_PAGES && list.length >= TRENDING_PAGE_SIZE };
}