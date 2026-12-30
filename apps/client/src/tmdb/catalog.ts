// Rail -> endpoint mapping and the chip model (mechanics TZ «Механика
// каталога TMDB» 2026-12-10, §4-5). Pure functions plus one fetch
// orchestrator; no DOM, so the mapping is unit-testable (catalog.test.ts).
//
// Endpoint choice per rail/tab (mechanics TZ 4): tv «upcoming» has no
// /tv/upcoming endpoint on TMDB, the on-the-air feed is its equivalent.
// The legacy merged rails (films/series tabs) combine movie + tv with a
// kind:id dedupe (numeric ids can collide across kinds); the «Все» tab
// rails (owner structure 2026-12-11) are single-kind. No artificial cap -
// the rail scrolls horizontally.

import type { Language } from '../settings/settings';
import { TMDB_IMAGE_BASE } from './client';
import type { TmdbClient, TmdbItem, TmdbResult } from './client';

export type TabId = 'all' | 'films' | 'series';
export type RailId =
  | 'popular'
  | 'watching'
  | 'upcoming'
  | 'best'
  | 'trending'
  | 'moviesPopular'
  | 'seriesPopular'
  | 'nowPlaying'
  | 'comingSoon'
  | 'onTv'
  | 'airingToday'
  | 'topRatedMovies'
  | 'topRatedSeries';
export type MediaKind = 'movie' | 'tv';

// «Фильмы»/«Сериалы» keep the original four merged rails; «Все» carries the
// owner's nine-rail structure (owner decision 2026-12-11, design TZ 5.3).
export const FILMS_SERIES_RAIL_IDS: RailId[] = [
  'popular',
  'watching',
  'upcoming',
  'best',
];
export const ALL_RAIL_IDS: RailId[] = [
  'trending',
  'moviesPopular',
  'seriesPopular',
  'nowPlaying',
  'comingSoon',
  'onTv',
  'airingToday',
  'topRatedMovies',
  'topRatedSeries',
];

export function railsForTab(tab: TabId): RailId[] {
  return tab === 'all' ? ALL_RAIL_IDS : FILMS_SERIES_RAIL_IDS;
}

export interface RailSpec {
  kind: MediaKind;
  path: string;
}

// Single-kind endpoints for the «Все» tab rails (owner structure
// 2026-12-11): no movie+tv merge needed - each rail is kind-pure.
const ALL_TAB_SPECS: Record<string, RailSpec> = {
  trending: { kind: 'movie', path: '/trending/all/week' },
  moviesPopular: { kind: 'movie', path: '/movie/popular' },
  seriesPopular: { kind: 'tv', path: '/tv/popular' },
  nowPlaying: { kind: 'movie', path: '/movie/now_playing' },
  comingSoon: { kind: 'movie', path: '/movie/upcoming' },
  onTv: { kind: 'tv', path: '/tv/on_the_air' },
  airingToday: { kind: 'tv', path: '/tv/airing_today' },
  topRatedMovies: { kind: 'movie', path: '/movie/top_rated' },
  topRatedSeries: { kind: 'tv', path: '/tv/top_rated' },
};

export function railSpecs(tab: TabId, rail: RailId): RailSpec[] {
  let kinds: MediaKind[];
  if (tab === 'films') {
    kinds = ['movie'];
  } else if (tab === 'series') {
    kinds = ['tv'];
  } else {
    kinds = ['movie', 'tv'];
  }
  const allTabSpec = ALL_TAB_SPECS[rail];
  if (allTabSpec !== undefined && tab === 'all') {
    return [allTabSpec];
  }
  const specs: RailSpec[] = [];
  for (let i = 0; i < kinds.length; i += 1) {
    const kind = kinds[i];
    if (kind === undefined) {
      continue;
    }
    if (rail === 'popular') {
      specs.push({ kind, path: '/' + kind + '/popular' });
    } else if (rail === 'watching') {
      specs.push({ kind, path: '/trending/' + kind + '/week' });
    } else if (rail === 'upcoming') {
      specs.push({
        kind,
        path: kind === 'movie' ? '/movie/upcoming' : '/tv/on_the_air',
      });
    } else {
      specs.push({ kind, path: '/' + kind + '/top_rated' });
    }
  }
  return specs;
}

// Placeholder for the live-viewer counter (mechanics TZ 5, open question
// 1): TMDB exposes no viewership. The number is deterministic from the
// real popularity field and will be replaced by the analytics/backend
// source; the label stays «N смотрят» until then.
export function watchingCount(item: TmdbItem): number {
  return Math.round((item.popularity || 0) * 37);
}

// Localized short month names for the premiere meta line (design TZ 5.4).
const MONTHS: Record<Language, string[]> = {
  ru: [
    'янв', 'фев', 'мар', 'апр', 'май', 'июн',
    'июл', 'авг', 'сен', 'окт', 'ноя', 'дек',
  ],
  en: [
    'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
    'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
  ],
};

export interface Chip {
  key: string;
  kind: MediaKind;
  title: string;
  /** Original title (original_title/original_name, '' when absent). Kept for
   * searching/matching; the catalog UI does not show it (owner 2026-12-29). */
  originalTitle?: string;
  year: string;
  date: string;
  // ISO premiere date (release_date/first_air_date, '' when absent); kept
  // next to the localized `date` for the past-date check in airingNow().
  rawDate: string;
  watching: string;
  rating: string;
  poster: string | null;
  // Greptile PR #93 P2 (F5): wide backdrop URL (null when TMDB has none);
  // the hero frame prefers it over the portrait poster. Optional/additive -
  // existing Chip literals stay valid.
  backdrop?: string | null;
  gradient: string;
}

export function mapChip(
  item: TmdbItem,
  kind: MediaKind,
  language: Language,
): Chip {
  const title =
    item.title ||
    item.name ||
    item.original_title ||
    item.original_name ||
    '-';
  const originalTitle = item.original_title || item.original_name || '';
  const raw = item.release_date || item.first_air_date || '';
  const year = raw.length >= 4 ? raw.slice(0, 4) : '';
  let date = '';
  if (raw.length >= 10) {
    const month = parseInt(raw.slice(5, 7), 10);
    const day = parseInt(raw.slice(8, 10), 10);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      date = day + ' ' + MONTHS[language][month - 1] + ' ' + raw.slice(0, 4);
    }
  }
  // Badge only when there is something to rate (mechanics TZ 5).
  const rating =
    (item.vote_count || 0) > 0 ? (item.vote_average || 0).toFixed(1) : '';
  const poster = item.poster_path
    ? TMDB_IMAGE_BASE + item.poster_path
    : null;
  // Greptile PR #93 P2 (F5): wide backdrop for the hero frame - same
  // TMDB_IMAGE_BASE + path pattern as poster (no width helper exists).
  const backdrop = item.backdrop_path
    ? TMDB_IMAGE_BASE + item.backdrop_path
    : null;
  const id = Math.abs(item.id);
  return {
    key: kind + ':' + item.id,
    kind,
    title,
    originalTitle,
    year,
    date,
    rawDate: raw,
    watching: String(watchingCount(item)),
    rating,
    poster,
    backdrop,
    gradient: 'g' + (1 + (id % 9)),
  };
}

// «Сейчас в эфире» for the upcoming rail (mechanics TZ open question 6,
// decided 2026-12-11): /tv/on_the_air lists currently airing shows whose
// first_air_date is the original premiere in the past; showing that date
// under «Ожидаемые» misleads (device test showed «17 дек 1989»), so tv
// chips with a past, valid premiere date get the airing label instead.
// ISO dates compare correctly as strings.
export function airingNow(chip: Chip, today: string): boolean {
  return (
    chip.kind === 'tv' &&
    chip.date !== '' &&
    chip.rawDate !== '' &&
    chip.rawDate < today
  );
}

interface MergedItem {
  kind: MediaKind;
  item: TmdbItem;
}

// Fetch one rail for one tab and map it to chips. Resolves with [] when the
// source lists are empty (the rail is then hidden, mechanics TZ 6); rejects
// when any source request fails (rail error state + retry).
export function fetchRailChips(
  client: TmdbClient,
  tab: TabId,
  rail: RailId,
  language: Language,
): Promise<Chip[]> {
  const specs = railSpecs(tab, rail);
  const requests: Array<Promise<TmdbResult>> = [];
  for (let i = 0; i < specs.length; i += 1) {
    const spec = specs[i];
    if (spec === undefined) {
      continue;
    }
    requests.push(client.get(spec.path));
  }
  return Promise.all(requests).then((results) => {
    const merged: MergedItem[] = [];
    const seen: Record<string, boolean> = {};
    for (let s = 0; s < specs.length; s += 1) {
      const spec = specs[s];
      const res = results[s];
      if (spec === undefined || res === undefined) {
        // Unreachable: Promise.all preserves length; guard for the type.
        continue;
      }
      const list = res.results || [];
      for (let i = 0; i < list.length; i += 1) {
        const item = list[i];
        if (item === undefined) {
          continue;
        }
        // Trending carries media_type; list endpoints do not. An explicit
        // media_type outside movie/tv (e.g. person from /trending/all/week)
        // is not a catalog item - skip it BEFORE the kind fallback, so a
        // person never becomes a movie chip and its numeric id cannot be
        // deduped against (and suppress) a real movie (CodeRabbit finding,
        // PR #18). Results that omit media_type keep the spec.kind fallback.
        if (
          item.media_type !== undefined &&
          item.media_type !== 'movie' &&
          item.media_type !== 'tv'
        ) {
          continue;
        }
        const itemKind: MediaKind =
          item.media_type === 'movie' || item.media_type === 'tv'
            ? item.media_type
            : spec.kind;
        const dedupeKey = itemKind + ':' + item.id;
        if (!seen[dedupeKey]) {
          seen[dedupeKey] = true;
          merged.push({ kind: itemKind, item });
        }
      }
    }
    const chips: Chip[] = [];
    for (let i = 0; i < merged.length; i += 1) {
      const entry = merged[i];
      if (entry !== undefined) {
        chips.push(mapChip(entry.item, entry.kind, language));
      }
    }
    return chips;
  });
}