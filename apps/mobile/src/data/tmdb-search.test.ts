import { describe, expect, it } from 'vitest';
import type { TmdbClient } from '../../../client/src/tmdb/client';
import { fetchSearchMultiPage, fetchSearchPage } from './tmdb-search';

type GetResult = Awaited<ReturnType<TmdbClient['get']>>;

function fakeClient(results: unknown[]): {
  client: TmdbClient;
  calls: Array<{ path: string; params: Record<string, string | number> | undefined }>;
} {
  const calls: Array<{ path: string; params: Record<string, string | number> | undefined }> = [];
  const client = {
    get: async (path: string, params?: Record<string, string | number>) => {
      calls.push({ path, params });
      return { results } as unknown as GetResult;
    },
  } as unknown as TmdbClient;
  return { client, calls };
}

describe('fetchSearchPage', () => {
  const movieItem = {
    id: 550,
    title: 'Бойцовский клуб',
    original_title: 'Fight Club',
    poster_path: '/p.jpg',
    release_date: '1999-10-15',
    vote_average: 8.4,
  };

  it('uses /search/movie for movies and passes the query/page', async () => {
    const { client, calls } = fakeClient([movieItem]);
    const res = await fetchSearchPage(client, 'movie', 'Бойцовский клуб', 2);
    expect(calls[0]?.path).toBe('/search/movie');
    expect(calls[0]?.params).toEqual({
      query: 'Бойцовский клуб',
      page: 2,
      include_adult: 'false',
    });
    expect(res.chips).toHaveLength(1);
    expect(res.chips[0]?.key).toBe('movie:550');
    expect(res.chips[0]?.title).toBe('Бойцовский клуб');
  });

  it('uses /search/tv for series', async () => {
    const { client, calls } = fakeClient([]);
    const res = await fetchSearchPage(client, 'tv', 'Дом', 1);
    expect(calls[0]?.path).toBe('/search/tv');
    expect(res.chips).toEqual([]);
    expect(res.hasMore).toBe(false);
  });

  it('hasMore is true only for a full page', async () => {
    const full = Array.from({ length: 20 }, (_, i) => ({ ...movieItem, id: i + 1 }));
    const { client } = fakeClient(full);
    const res = await fetchSearchPage(client, 'movie', 'x', 1);
    expect(res.hasMore).toBe(true);
  });
});

describe('fetchSearchMultiPage', () => {
  const movie = {
    id: 550,
    title: 'Бойцовский клуб',
    poster_path: '/p.jpg',
    release_date: '1999-10-15',
    vote_average: 8.4,
  };

  it('uses /search/multi and keeps only movie and tv results', async () => {
    const { client, calls } = fakeClient([
      { ...movie, media_type: 'movie' },
      { id: 7, name: 'Сериал', media_type: 'tv', first_air_date: '2020-01-01' },
      { id: 9, name: 'Актёр', media_type: 'person' },
    ]);
    const res = await fetchSearchMultiPage(client, 'дом', 1);
    expect(calls[0]?.path).toBe('/search/multi');
    expect(calls[0]?.params?.query).toBe('дом');
    expect(res.chips.map((c) => c.key)).toEqual(['movie:550', 'tv:7']);
  });
});
