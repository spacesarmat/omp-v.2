// Catalog mapping tests (mechanics TZ §4-5): rail -> endpoint table,
// chip model fields and the «Все» merge with kind:id dedupe. Pure logic,
// no DOM (fake client for the orchestrator).

import { describe, expect, it } from 'vitest';
import {
  ALL_RAIL_IDS,
  FILMS_SERIES_RAIL_IDS,
  airingNow,
  fetchRailChips,
  mapChip,
  railSpecs,
  railsForTab,
  watchingCount,
} from './catalog';
import type { TmdbClient, TmdbResult } from './client';

function result(ids: number[]): TmdbResult {
  const results = ids.map((id) => ({
    id,
    title: 'Movie ' + id,
    release_date: '2025-03-09',
    vote_average: 7.5,
    vote_count: 100,
    popularity: 10,
    poster_path: '/p' + id + '.jpg',
  }));
  return { page: 1, results };
}

function fakeClient(byPath: Record<string, TmdbResult>): TmdbClient {
  return {
    get(path: string) {
      const data = byPath[path];
      if (data === undefined) {
        return Promise.reject(new Error('tmdb:404 ' + path));
      }
      return Promise.resolve(data);
    },
    checkKey() {
      return Promise.resolve(true);
    },
  };
}

describe('railSpecs', () => {
  it('maps every rail to the movie/tv endpoints per tab', () => {
    expect(railSpecs('films', 'popular')).toEqual([
      { kind: 'movie', path: '/movie/popular' },
    ]);
    expect(railSpecs('series', 'upcoming')).toEqual([
      { kind: 'tv', path: '/tv/on_the_air' },
    ]);
    expect(railSpecs('films', 'watching')).toEqual([
      { kind: 'movie', path: '/trending/movie/week' },
    ]);
    expect(railSpecs('series', 'best')).toEqual([
      { kind: 'tv', path: '/tv/top_rated' },
    ]);
    expect(railSpecs('all', 'upcoming')).toEqual([
      { kind: 'movie', path: '/movie/upcoming' },
      { kind: 'tv', path: '/tv/on_the_air' },
    ]);
  });

  it('maps the «Все» tab rails to single-kind endpoints (owner 2026-12-11)', () => {
    expect(railSpecs('all', 'trending')).toEqual([
      { kind: 'movie', path: '/trending/all/week' },
    ]);
    expect(railSpecs('all', 'moviesPopular')).toEqual([
      { kind: 'movie', path: '/movie/popular' },
    ]);
    expect(railSpecs('all', 'seriesPopular')).toEqual([
      { kind: 'tv', path: '/tv/popular' },
    ]);
    expect(railSpecs('all', 'nowPlaying')).toEqual([
      { kind: 'movie', path: '/movie/now_playing' },
    ]);
    expect(railSpecs('all', 'comingSoon')).toEqual([
      { kind: 'movie', path: '/movie/upcoming' },
    ]);
    expect(railSpecs('all', 'onTv')).toEqual([
      { kind: 'tv', path: '/tv/on_the_air' },
    ]);
    expect(railSpecs('all', 'airingToday')).toEqual([
      { kind: 'tv', path: '/tv/airing_today' },
    ]);
    expect(railSpecs('all', 'topRatedMovies')).toEqual([
      { kind: 'movie', path: '/movie/top_rated' },
    ]);
    expect(railSpecs('all', 'topRatedSeries')).toEqual([
      { kind: 'tv', path: '/tv/top_rated' },
    ]);
  });

  it('covers the per-tab rail lists', () => {
    expect(railsForTab('all')).toEqual(ALL_RAIL_IDS);
    expect(ALL_RAIL_IDS).toEqual([
      'trending',
      'moviesPopular',
      'seriesPopular',
      'nowPlaying',
      'comingSoon',
      'onTv',
      'airingToday',
      'topRatedMovies',
      'topRatedSeries',
    ]);
    expect(railsForTab('films')).toEqual(FILMS_SERIES_RAIL_IDS);
    expect(railsForTab('series')).toEqual(FILMS_SERIES_RAIL_IDS);
    expect(FILMS_SERIES_RAIL_IDS).toEqual([
      'popular',
      'watching',
      'upcoming',
      'best',
    ]);
  });
});

describe('mapChip', () => {
  it('maps a movie item to the chip model', () => {
    const chip = mapChip(
      {
        id: 42,
        title: 'Dune',
        release_date: '2021-10-15',
        vote_average: 8.05,
        vote_count: 1000,
        popularity: 2,
        poster_path: '/abc.jpg',
      },
      'movie',
      'ru',
    );
    expect(chip.key).toBe('movie:42');
    expect(chip.title).toBe('Dune');
    expect(chip.year).toBe('2021');
    expect(chip.date).toBe('15 окт 2021');
    expect(chip.rating).toBe('8.1');
    expect(chip.watching).toBe('74');
    expect(chip.poster).toBe('https://image.tmdb.org/t/p/w342/abc.jpg');
    expect(chip.gradient).toMatch(/^g[1-9]$/);
  });

  it('falls back to name/original names and localizes dates for en', () => {
    const chip = mapChip(
      { id: 7, original_name: 'Original Show', first_air_date: '2020-01-02' },
      'tv',
      'en',
    );
    expect(chip.title).toBe('Original Show');
    expect(chip.date).toBe('2 Jan 2020');
    expect(chip.year).toBe('2020');
  });

  it('maps the original title (original_title / original_name), empty when absent (design 2026-12-29)', () => {
    const movie = mapChip(
      { id: 1, title: 'Дюна', original_title: 'Dune' },
      'movie',
      'ru',
    );
    expect(movie.title).toBe('Дюна');
    expect(movie.originalTitle).toBe('Dune');
    const tv = mapChip(
      { id: 2, name: 'Тьма', original_name: 'Dark' },
      'tv',
      'ru',
    );
    expect(tv.originalTitle).toBe('Dark');
    expect(mapChip({ id: 3, title: 'Only' }, 'movie', 'ru').originalTitle).toBe('');
  });

  it('hides the rating badge without votes and the poster without a path', () => {
    const chip = mapChip(
      { id: 9, title: 'No votes', vote_average: 0, vote_count: 0 },
      'movie',
      'ru',
    );
    expect(chip.rating).toBe('');
    expect(chip.poster).toBeNull();
    expect(chip.date).toBe('');
  });

  it('maps backdrop_path to the backdrop URL, null when absent (PR #93 F5)', () => {
    const withBackdrop = mapChip(
      { id: 1, title: 'T', poster_path: '/p.jpg', backdrop_path: '/bd.jpg' },
      'movie',
      'ru',
    );
    expect(withBackdrop.backdrop).toBe('https://image.tmdb.org/t/p/w342/bd.jpg');
    expect(withBackdrop.poster).toBe('https://image.tmdb.org/t/p/w342/p.jpg');
    const withoutBackdrop = mapChip({ id: 2, title: 'U' }, 'movie', 'ru');
    expect(withoutBackdrop.backdrop).toBeNull();
  });

  it('derives the watching placeholder deterministically from popularity', () => {
    expect(watchingCount({ id: 1, popularity: 0 })).toBe(0);
    expect(watchingCount({ id: 1, popularity: 1.5 })).toBe(56);
    expect(watchingCount({ id: 1 })).toBe(0);
  });
});

// airingNow (mechanics TZ open question 6, decided 2026-12-11): tv chips
// from /tv/on_the_air carry past premiere dates; they get the «Сейчас в
// эфире» label in the upcoming rail instead of a misleading date.
describe('airingNow', () => {
  it('labels a tv chip whose premiere date is in the past', () => {
    const chip = mapChip(
      { id: 1, name: 'Old show', first_air_date: '1989-12-17' },
      'tv',
      'ru',
    );
    expect(airingNow(chip, '2026-12-11')).toBe(true);
  });

  it('does not label movies with past dates (movie/upcoming is future)', () => {
    const chip = mapChip(
      { id: 2, title: 'Old movie', release_date: '2020-01-01' },
      'movie',
      'ru',
    );
    expect(airingNow(chip, '2026-12-11')).toBe(false);
  });

  it('does not label a tv chip with a future date', () => {
    const chip = mapChip(
      { id: 3, name: 'New show', first_air_date: '2027-01-01' },
      'tv',
      'ru',
    );
    expect(airingNow(chip, '2026-12-11')).toBe(false);
  });

  it('does not label chips without a valid date', () => {
    const chip = mapChip({ id: 4, name: 'No date' }, 'tv', 'ru');
    expect(airingNow(chip, '2026-12-11')).toBe(false);
    expect(chip.rawDate).toBe('');
  });
});

describe('fetchRailChips', () => {
  it('merges movie+tv for the «Все» tab with a kind:id dedupe', () => {
    const client = fakeClient({
      '/movie/popular': result([1, 2]),
      '/tv/popular': result([1, 3]), // same numeric id, other kind
    });
    return fetchRailChips(client, 'all', 'popular', 'ru').then((chips) => {
      expect(chips.map((chip) => chip.key)).toEqual([
        'movie:1',
        'movie:2',
        'tv:1',
        'tv:3',
      ]);
    });
  });

  it('uses the single kind for the films/series tabs', () => {
    const client = fakeClient({ '/movie/popular': result([5]) });
    return fetchRailChips(client, 'films', 'popular', 'ru').then((chips) => {
      expect(chips).toHaveLength(1);
      const chip = chips[0];
      if (chip === undefined) {
        throw new Error('unreachable: one chip expected');
      }
      expect(chip.key).toBe('movie:5');
    });
  });

  it('resolves with [] when the source list is empty', () => {
    const client = fakeClient({ '/movie/popular': { page: 1, results: [] } });
    return fetchRailChips(client, 'films', 'popular', 'ru').then((chips) => {
      expect(chips).toEqual([]);
    });
  });

  it('rejects when a source request fails (rail error state)', () => {
    const client = fakeClient({});
    return fetchRailChips(client, 'films', 'popular', 'ru').then(
      () => {
        throw new Error('unreachable: must reject');
      },
      (error: Error) => {
        expect(error.message.indexOf('tmdb:404')).toBe(0);
      },
    );
  });

  it('honors media_type on trending items when merging', () => {
    const trendingMovie: TmdbResult = {
      page: 1,
      results: [{ id: 11, media_type: 'movie', title: 'M', popularity: 1 }],
    };
    const trendingTv: TmdbResult = {
      page: 1,
      results: [{ id: 11, media_type: 'tv', name: 'T', popularity: 1 }],
    };
    const client = fakeClient({
      '/trending/movie/week': trendingMovie,
      '/trending/tv/week': trendingTv,
    });
    return fetchRailChips(client, 'all', 'watching', 'ru').then((chips) => {
      expect(chips.map((chip) => chip.key)).toEqual(['movie:11', 'tv:11']);
    });
  });

  it('skips an explicit media_type outside movie/tv before the fallback', () => {
    // /trending/all/week returns people alongside movies and tv. A person
    // must not become a movie chip, and - sharing a numeric id with a real
    // movie here - must not be deduped against it (CodeRabbit finding,
    // PR #18).
    const trending: TmdbResult = {
      page: 1,
      results: [
        { id: 11, media_type: 'person', name: 'Someone' },
        { id: 11, media_type: 'movie', title: 'M', popularity: 1 },
        { id: 12, media_type: 'tv', name: 'T', popularity: 1 },
      ],
    };
    const client = fakeClient({ '/trending/all/week': trending });
    return fetchRailChips(client, 'all', 'trending', 'ru').then((chips) => {
      expect(chips.map((chip) => chip.key)).toEqual(['movie:11', 'tv:12']);
    });
  });

  it('keeps the spec.kind fallback for list results that omit media_type', () => {
    // movie/popular has no media_type on its items: the spec kind applies.
    const client = fakeClient({ '/movie/popular': result([7]) });
    return fetchRailChips(client, 'films', 'popular', 'ru').then((chips) => {
      expect(chips.map((chip) => chip.key)).toEqual(['movie:7']);
    });
  });
});