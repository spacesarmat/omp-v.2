import { describe, expect, it } from 'vitest';
import type { TmdbClient } from '../../../client/src/tmdb/client';
import {
  HOME_RAILS,
  fetchHomeRail,
  fetchHomeSections,
} from './tmdb-home';

type GetResult = Awaited<ReturnType<TmdbClient['get']>>;

function fakeClient(byPath: Record<string, unknown[]>): {
  client: TmdbClient;
  calls: Array<{ path: string; params: Record<string, string | number> | undefined }>;
} {
  const calls: Array<{ path: string; params: Record<string, string | number> | undefined }> = [];
  const client = {
    get: async (path: string, params?: Record<string, string | number>) => {
      calls.push({ path, params });
      return { results: byPath[path] ?? [] } as unknown as GetResult;
    },
  } as unknown as TmdbClient;
  return { client, calls };
}

const movie = {
  id: 1,
  title: 'Фильм',
  poster_path: '/m.jpg',
  release_date: '2026-01-01',
  vote_average: 7,
  vote_count: 10,
};
const tv = {
  id: 2,
  name: 'Сериал',
  poster_path: '/t.jpg',
  first_air_date: '2025-01-01',
  vote_average: 8,
  vote_count: 10,
};
const person = { id: 3, media_type: 'person', name: 'Актёр' };

describe('fetchHomeRail', () => {
  const trending = HOME_RAILS[0];

  it('trendingToday is mixed: skips person entries and keeps movie + tv', async () => {
    const { client, calls } = fakeClient({
      '/trending/all/day': [
        { ...movie, media_type: 'movie' },
        { ...tv, media_type: 'tv' },
        person,
      ],
    });
    const { chips, stale } = await fetchHomeRail(client, trending as (typeof HOME_RAILS)[number]);
    expect(calls[0]?.path).toBe('/trending/all/day');
    expect(chips.map((c) => c.key)).toEqual(['movie:1', 'tv:2']);
    expect(stale).toBe(false);
  });

  it('single-kind rails map with their own kind', async () => {
    const { client, calls } = fakeClient({ '/tv/on_the_air': [tv] });
    const rail = HOME_RAILS.find((r) => r.id === 'onTv');
    const { chips } = await fetchHomeRail(client, rail as (typeof HOME_RAILS)[number]);
    expect(calls[0]?.path).toBe('/tv/on_the_air');
    expect(chips[0]?.key).toBe('tv:2');
    expect(chips[0]?.title).toBe('Сериал');
  });
});

describe('fetchHomeSections', () => {
  it('requests every rail once and returns titled sections in order', async () => {
    const { client, calls } = fakeClient({
      '/trending/all/day': [{ ...movie, media_type: 'movie' }],
      '/movie/now_playing': [movie],
    });
    const { sections, stale, missing, offline } = await fetchHomeSections(client);
    expect(stale).toBe(false);
    expect(missing).toEqual([]);
    expect(offline).toBe(false);
    expect(calls.map((c) => c.path)).toEqual(HOME_RAILS.map((r) => r.path));
    expect(sections.map((s) => s.title)).toEqual([
      'Популярное сегодня',
      'Сейчас в кино',
      'Сейчас на ТВ',
      'Сегодня в эфире',
      'Популярные сериалы',
    ]);
    expect(sections[0]?.chips).toHaveLength(1);
    expect(sections[1]?.chips).toHaveLength(1);
    expect(sections[2]?.chips).toEqual([]);
  });

  it('keeps loaded rails when one rail fails', async () => {
    const client = {
      get: async (path: string) => {
        if (path === '/tv/on_the_air') throw new Error('offline');
        return { results: path === '/movie/now_playing' ? [movie] : [] } as unknown as GetResult;
      },
    } as unknown as TmdbClient;
    const { sections, missing, offline } = await fetchHomeSections(client);
    expect(sections.map((s) => s.id)).toEqual([
      'trendingToday',
      'nowPlaying',
      'airingToday',
      'seriesPopular',
    ]);
    expect(sections[1]?.chips.map((c) => c.key)).toEqual(['movie:1']);
    expect(missing).toEqual(['onTv']);
    expect(offline).toBe(false);
  });

  it('reports offline when a failed rail rejects with tmdb:network', async () => {
    const client = {
      get: async (path: string) => {
        if (path === '/tv/on_the_air') throw new Error('tmdb:network');
        return { results: [] } as unknown as GetResult;
      },
    } as unknown as TmdbClient;
    const { missing, offline } = await fetchHomeSections(client);
    expect(missing).toEqual(['onTv']);
    expect(offline).toBe(true);
  });

  it('retries only the given rails', async () => {
    const { client, calls } = fakeClient({ '/tv/on_the_air': [tv] });
    const rail = HOME_RAILS.find((r) => r.id === 'onTv');
    const { sections, missing } = await fetchHomeSections(client, [
      rail as (typeof HOME_RAILS)[number],
    ]);
    expect(calls.map((c) => c.path)).toEqual(['/tv/on_the_air']);
    expect(sections.map((s) => s.id)).toEqual(['onTv']);
    expect(missing).toEqual([]);
  });

  it('rejects only when no rail can be loaded', async () => {
    const client = {
      get: async () => {
        throw new Error('offline');
      },
    } as unknown as TmdbClient;
    await expect(fetchHomeSections(client)).rejects.toThrow('offline');
  });

  it('allowEmpty preserves the aggregate offline classification when every retried rail fails', async () => {
    const client = {
      get: async (path: string) => {
        if (path === '/tv/on_the_air') throw new Error('tmdb:network');
        throw new Error('http:500');
      },
    } as unknown as TmdbClient;
    const rails = HOME_RAILS.filter((r) => r.id === 'onTv' || r.id === 'airingToday');
    const result = await fetchHomeSections(client, rails, { allowEmpty: true });
    expect(result.sections).toEqual([]);
    expect(result.missing).toEqual(['onTv', 'airingToday']);
    expect(result.offline).toBe(false);
  });

  it('allowEmpty reports offline when every failed rail is a network error', async () => {
    const client = {
      get: async () => {
        throw new Error('tmdb:network');
      },
    } as unknown as TmdbClient;
    const rails = HOME_RAILS.filter((r) => r.id === 'onTv' || r.id === 'airingToday');
    const result = await fetchHomeSections(client, rails, { allowEmpty: true });
    expect(result.missing).toEqual(['onTv', 'airingToday']);
    expect(result.offline).toBe(true);
  });
});
