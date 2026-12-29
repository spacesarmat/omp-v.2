// tmdb-person tests (spec 2026-12-29-mobile-catalog-extension Task 2): pure
// person-detail mapping + fetch seam. Same style as tmdb-details.test.ts
// (real code, scripted fakes for the client seam).

import { describe, expect, it } from 'vitest';
import type { TmdbClient, TmdbResult } from '../../../client/src/tmdb/client';
import { fetchPersonDetail, mapPersonDetail } from './tmdb-person';

describe('mapPersonDetail', () => {
  const raw = {
    name: 'Брэд Питт',
    biography: 'Американский актёр.',
    profile_path: '/p.jpg',
    movie_credits: {
      cast: [
        { id: 550, media_type: 'movie', title: 'Бойцовский клуб', release_date: '1999-10-15' },
        { id: 550, media_type: 'movie', title: 'Дубль' },
      ],
      crew: [
        { id: 550, media_type: 'movie', title: 'Дубль из crew' },
        { id: 13, media_type: 'movie', title: 'Форрест Гамп' },
      ],
    },
  };

  it('maps the full person detail', () => {
    const p = mapPersonDetail(raw);
    expect(p.name).toBe('Брэд Питт');
    expect(p.photo).toBe('https://image.tmdb.org/t/p/w342/p.jpg');
    expect(p.biography).toBe('Американский актёр.');
    // cast + crew deduped by chip key (550 appears once), order: cast first.
    expect(p.knownFor.map((c) => c.key)).toEqual(['movie:550', 'movie:13']);
    expect(p.knownFor[0]?.title).toBe('Бойцовский клуб');
  });

  it('is null-safe: missing profile_path/biography, empty object', () => {
    const p = mapPersonDetail({ name: 'X' });
    expect(p.name).toBe('X');
    expect(p.photo).toBeNull();
    expect(p.biography).toBe('');
    expect(p.knownFor).toEqual([]);
    const empty = mapPersonDetail({});
    expect(empty.name).toBe('—');
    expect(empty.photo).toBeNull();
    expect(empty.biography).toBe('');
    expect(empty.knownFor).toEqual([]);
  });

  it('caps knownFor at 10 and dedupes by chip key', () => {
    const cast = Array.from({ length: 12 }, (_, i) => ({
      id: 200 + i,
      media_type: 'movie',
      title: 'T' + String(i),
    }));
    const p = mapPersonDetail({
      name: 'X',
      movie_credits: { cast, crew: [] },
    });
    expect(p.knownFor).toHaveLength(10);
    expect(p.knownFor[9]?.key).toBe('movie:209');
  });

  it('falls back kind by field presence when media_type is absent', () => {
    const p = mapPersonDetail({
      name: 'X',
      movie_credits: {
        cast: [
          { id: 2, name: 'Тьма', first_air_date: '2017-09-01' },
          { id: 3, title: 'Fight Club' },
        ],
        crew: [],
      },
    });
    expect(p.knownFor.map((c) => c.kind)).toEqual(['tv', 'movie']);
  });

  it('is garbage-safe: non-record credits entries are skipped', () => {
    const p = mapPersonDetail({
      name: 'X',
      movie_credits: { cast: [null, 42, { id: 'x' }, { id: 9, title: 'Ok' }], crew: 'nope' },
    });
    expect(p.knownFor.map((c) => c.key)).toEqual(['movie:9']);
    expect(mapPersonDetail(null).knownFor).toEqual([]);
    expect(mapPersonDetail('garbage').knownFor).toEqual([]);
  });
});

describe('fetchPersonDetail', () => {
  function fakeClient(
    impl: (path: string, params?: Record<string, string | number>) => Promise<TmdbResult>,
  ): { client: TmdbClient; calls: Array<{ path: string; params?: Record<string, string | number> }> } {
    const calls: Array<{ path: string; params?: Record<string, string | number> }> = [];
    const client: TmdbClient = {
      get: async (path, params) => {
        calls.push({ path, params });
        return impl(path, params);
      },
      checkKey: async () => true,
    };
    return { client, calls };
  }

  it('requests /person/{id} with append_to_response=movie_credits and maps the body', async () => {
    const body = {
      name: 'X',
      profile_path: '/q.jpg',
      biography: 'Bio.',
      movie_credits: { cast: [{ id: 5, media_type: 'movie', title: 'M' }], crew: [] },
    };
    const { client, calls } = fakeClient(async () => body as unknown as TmdbResult);
    const p = await fetchPersonDetail(client, 287);
    expect(calls[0]).toEqual({
      path: '/person/287',
      params: { append_to_response: 'movie_credits' },
    });
    expect(p.name).toBe('X');
    expect(p.photo).toBe('https://image.tmdb.org/t/p/w342/q.jpg');
    expect(p.biography).toBe('Bio.');
    expect(p.knownFor.map((c) => c.key)).toEqual(['movie:5']);
  });

  it('propagates a rejected client', async () => {
    const { client } = fakeClient(async () => {
      throw new Error('tmdb:404');
    });
    await expect(fetchPersonDetail(client, 1)).rejects.toThrow('tmdb:404');
  });
});