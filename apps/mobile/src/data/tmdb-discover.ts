// Paged discover feed for the mobile catalog «Фильмы»/«Сериалы» modes
// (owner 2026-12-25: sorting + genre filters; apps/client core untouched).
// Same page-size/cap rules as tmdb-trending; mapping via the shared mapChip.
import { mapChip } from '../../../client/src/tmdb/catalog';
import type { Chip, MediaKind } from '../../../client/src/tmdb/catalog';
import type { TmdbClient } from '../../../client/src/tmdb/client';
import { TRENDING_MAX_PAGES, TRENDING_PAGE_SIZE } from './tmdb-trending';
import type { YearRange } from './year-range';
import { withGenreIds } from './chip-genres';

export type SortId = 'popularity' | 'rating' | 'date';

export const SORT_ORDER: SortId[] = ['popularity', 'rating', 'date'];

export const SORT_LABELS: Record<SortId, string> = {
  popularity: 'популярности',
  rating: 'рейтингу',
  date: 'дате',
};

function sortByFor(kind: MediaKind, sort: SortId): string {
  if (sort === 'rating') {
    return 'vote_average.desc';
  }
  if (sort === 'date') {
    return kind === 'movie' ? 'primary_release_date.desc' : 'first_air_date.desc';
  }
  return 'popularity.desc';
}

export interface GenreOption {
  id: number;
  name: string;
}

/** Genre list for the filter sheet and detailed rows; stale is true when the
 * list came from the expired cache after a network failure. */
export async function fetchGenres(
  client: TmdbClient,
  kind: MediaKind,
): Promise<{ genres: GenreOption[]; stale: boolean }> {
  const res = await client.get(kind === 'movie' ? '/genre/movie/list' : '/genre/tv/list');
  const list = (res as { genres?: GenreOption[] }).genres || [];
  return { genres: list, stale: res.stale === true };
}

export async function fetchDiscoverPage(
  client: TmdbClient,
  kind: MediaKind,
  sort: SortId,
  genreId: number | null,
  page: number,
  range: YearRange | null = null,
): Promise<{ chips: Chip[]; hasMore: boolean; stale: boolean }> {
  const params: Record<string, string | number> = {
    page,
    sort_by: sortByFor(kind, sort),
  };
  if (sort === 'rating') {
    // TMDB returns an (almost) empty list for vote_average sort without a
    // vote floor.
    params['vote_count.gte'] = 50;
  }
  if (genreId !== null) {
    params['with_genres'] = String(genreId);
  }
  if (range !== null) {
    // «Год» filter, same as the themoviedb.org/movie and /tv pages: a decade
    // or a user-entered year/range bounds the release-date window
    // (primary_release_date / first_air_date).
    const dateKey = kind === 'movie' ? 'primary_release_date' : 'first_air_date';
    params[`${dateKey}.gte`] = `${range.from}-01-01`;
    params[`${dateKey}.lte`] = `${range.to}-12-31`;
  }
  const res = await client.get(kind === 'movie' ? '/discover/movie' : '/discover/tv', params);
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
    stale: res.stale === true,
  };
}