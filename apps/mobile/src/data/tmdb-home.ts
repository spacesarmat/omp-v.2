// «В тренде» home rails (owner 2026-12-29): TMDB home-page style sections,
// each with its own heading and endpoint - «Популярное сегодня» (trending
// today), «Сейчас в кино» (now playing), «Сейчас на ТВ» (on the air),
// «Сегодня в эфире» (airing today), «Популярные сериалы» (popular tv).
// Same mapping rules as tmdb-trending (skip non movie/tv media_type before
// the kind fallback) and mapChip via the shared core.
import { mapChip } from '../../../client/src/tmdb/catalog';
import type { Chip, MediaKind } from '../../../client/src/tmdb/catalog';
import type { TmdbClient } from '../../../client/src/tmdb/client';
import { withGenreIds } from './chip-genres';
import { isTmdbNetworkError } from './tmdb-network';

export type HomeRailId =
  | 'trendingToday'
  | 'nowPlaying'
  | 'onTv'
  | 'airingToday'
  | 'seriesPopular';

export interface HomeRailSpec {
  id: HomeRailId;
  title: string;
  path: string;
  kind: MediaKind | 'mixed';
}

export const HOME_RAILS: HomeRailSpec[] = [
  {
    id: 'trendingToday',
    title: 'Популярное сегодня',
    path: '/trending/all/day',
    kind: 'mixed',
  },
  { id: 'nowPlaying', title: 'Сейчас в кино', path: '/movie/now_playing', kind: 'movie' },
  { id: 'onTv', title: 'Сейчас на ТВ', path: '/tv/on_the_air', kind: 'tv' },
  { id: 'airingToday', title: 'Сегодня в эфире', path: '/tv/airing_today', kind: 'tv' },
  { id: 'seriesPopular', title: 'Популярные сериалы', path: '/tv/popular', kind: 'tv' },
];

export interface HomeSection {
  id: HomeRailId;
  title: string;
  chips: Chip[];
}

export interface HomeRailResult {
  chips: Chip[];
  stale: boolean;
}

export async function fetchHomeRail(
  client: TmdbClient,
  rail: HomeRailSpec,
  page = 1,
): Promise<HomeRailResult> {
  const res = await client.get(rail.path, { page });
  const list = res.results || [];
  const chips: Chip[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (item === undefined) {
      continue;
    }
    if (rail.kind === 'mixed') {
      const mediaType = (item as unknown as { media_type?: unknown }).media_type;
      if (mediaType !== 'movie' && mediaType !== 'tv') {
        continue;
      }
      chips.push(withGenreIds(mapChip(item, mediaType, 'ru'), item));
    } else {
      chips.push(withGenreIds(mapChip(item, rail.kind, 'ru'), item));
    }
  }
  return { chips, stale: res.stale === true };
}

export interface HomeSectionsResult {
  sections: HomeSection[];
  stale: boolean;
  /** Rails that failed in this load (no section for them). */
  missing: HomeRailId[];
  /** True when every failed rail failed for a network reason. */
  offline: boolean;
}

export interface FetchHomeSectionsOptions {
  /** Return an empty result instead of throwing when every rail fails. */
  allowEmpty?: boolean;
}

/** All home rails of the «В тренде» tab, first page each, in display order.
 * One failed rail (offline cache miss) must not hide the saved ones
 * (Greptile PR #95): keep every rail that loaded, and reject only when NO
 * rail could be loaded (the screen then shows the full error state). */
export async function fetchHomeSections(
  client: TmdbClient,
  rails: HomeRailSpec[] = HOME_RAILS,
  options: FetchHomeSectionsOptions = {},
): Promise<HomeSectionsResult> {
  const settled = await Promise.allSettled(
    rails.map((rail) => fetchHomeRail(client, rail, 1)),
  );
  const sections: HomeSection[] = [];
  const missing: HomeRailId[] = [];
  let stale = false;
  let firstError: unknown = null;
  let networkFailures = 0;
  rails.forEach((rail, index) => {
    const result = settled[index];
    if (result === undefined) return;
    if (result.status === 'fulfilled') {
      sections.push({ id: rail.id, title: rail.title, chips: result.value.chips });
      if (result.value.stale) stale = true;
    } else {
      missing.push(rail.id);
      if (isTmdbNetworkError(result.reason)) {
        networkFailures += 1;
      }
      if (firstError === null) {
        firstError = result.reason;
      }
    }
  });
  if (sections.length === 0 && firstError !== null && options.allowEmpty !== true) {
    throw firstError;
  }
  return {
    sections,
    stale,
    missing,
    offline: missing.length > 0 && networkFailures === missing.length,
  };
}
