// tmdb-person tests (spec 2026-12-29-mobile-catalog-extension Task 2): pure
// person-detail mapping + fetch seam. Same style as tmdb-details.test.ts
// (real code, scripted fakes for the client seam).

import { describe, expect, it } from 'vitest';
import type { TmdbClient, TmdbResult } from '../../../client/src/tmdb/client';
import { fetchPersonDetail, mapPersonCredits, mapPersonDetail, mapPersonInfo } from './tmdb-person';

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
        { id: 550, media_type: 'movie', title: 'Дубль из crew', job: 'Producer' },
        { id: 13, media_type: 'movie', title: 'Форрест Гамп', job: 'Director' },
      ],
    },
  };

  it('maps the full person detail', () => {
    const p = mapPersonDetail(raw);
    expect(p.name).toBe('Брэд Питт');
    expect(p.photo).toBe('https://image.tmdb.org/t/p/w342/p.jpg');
    expect(p.biography).toBe('Американский актёр.');
    // Cast first (550 deduped, keeps the character); crew job for 13 follows.
    expect(p.credits.map((c) => c.chip.key)).toEqual(['movie:550', 'movie:13']);
    expect(p.credits[0]?.chip.title).toBe('Бойцовский клуб');
    expect(p.credits[1]?.character).toBe('Режиссёр');
  });

  it('is null-safe: missing profile_path/biography, empty object', () => {
    const p = mapPersonDetail({ name: 'X' });
    expect(p.name).toBe('X');
    expect(p.photo).toBeNull();
    expect(p.biography).toBe('');
    expect(p.credits).toEqual([]);
    const empty = mapPersonDetail({});
    expect(empty.name).toBe('-');
    expect(empty.photo).toBeNull();
    expect(empty.biography).toBe('');
    expect(empty.credits).toEqual([]);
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
    expect(p.credits.map((c) => c.chip.kind)).toEqual(['tv', 'movie']);
  });

  it('is garbage-safe: non-record credits entries are skipped', () => {
    const p = mapPersonDetail({
      name: 'X',
      movie_credits: { cast: [null, 42, { id: 'x' }, { id: 9, title: 'Ok' }], crew: 'nope' },
    });
    expect(p.credits.map((c) => c.chip.key)).toEqual(['movie:9']);
    expect(mapPersonDetail(null).credits).toEqual([]);
    expect(mapPersonDetail('garbage').credits).toEqual([]);
  });
});

describe('mapPersonCredits', () => {
  it('builds the chronology: movie + tv cast and crew, newest first, undated last, deduped', () => {
    const credits = mapPersonCredits({
      movie_credits: {
        cast: [
          { id: 1, media_type: 'movie', title: 'Old', release_date: '2001-05-01', character: 'A' },
          { id: 1, media_type: 'movie', title: 'Old dup', release_date: '2001-05-01' },
          { id: 2, media_type: 'movie', title: 'Undated' },
        ],
        crew: [
          {
            id: 9,
            media_type: 'movie',
            title: 'Crew only',
            release_date: '2005-01-01',
            job: 'Director',
          },
        ],
      },
      tv_credits: {
        cast: [
          { id: 3, media_type: 'tv', name: 'Show', first_air_date: '2019-03-10', character: 'B' },
          { id: 4, media_type: 'tv', name: 'Show B', first_air_date: '2019-03-10', character: 'C' },
        ],
      },
    });
    expect(credits.map((c) => c.chip.key)).toEqual([
      'tv:3',
      'tv:4',
      'movie:9',
      'movie:1',
      'movie:2',
    ]);
    expect(credits[0]?.character).toBe('B');
    expect(credits[2]?.character).toBe('Режиссёр');
    expect(credits[3]?.character).toBe('A');
    expect(credits[4]?.character).toBe('');
  });

  it('shows crew jobs for non-actors, joins several jobs and keeps unknown jobs as-is', () => {
    const credits = mapPersonCredits({
      movie_credits: {
        cast: [],
        crew: [
          { id: 1, media_type: 'movie', title: 'Film', release_date: '2010-01-01', job: 'Director' },
          { id: 1, media_type: 'movie', title: 'Film', release_date: '2010-01-01', job: 'Writer' },
          { id: 1, media_type: 'movie', title: 'Film', release_date: '2010-01-01', job: 'Writer' },
          { id: 2, media_type: 'movie', title: 'Other', release_date: '2012-01-01', job: 'Grip' },
          { id: 3, media_type: 'movie', title: 'No job', release_date: '2013-01-01' },
        ],
      },
    });
    expect(credits.map((c) => c.chip.key)).toEqual(['movie:2', 'movie:1']);
    expect(credits[0]?.character).toBe('Grip');
    expect(credits[1]?.character).toBe('Режиссёр, Сценарист');
  });

  it('prefers the acting character when the same work is in cast and crew', () => {
    const credits = mapPersonCredits({
      movie_credits: {
        cast: [{ id: 1, media_type: 'movie', title: 'Film', character: 'Hero' }],
        crew: [{ id: 1, media_type: 'movie', title: 'Film', job: 'Director' }],
      },
    });
    expect(credits).toHaveLength(1);
    expect(credits[0]?.character).toBe('Hero');
  });

  it('is garbage-safe without credit blocks', () => {
    expect(mapPersonCredits({})).toEqual([]);
    expect(mapPersonCredits({ movie_credits: 'nope', tv_credits: { cast: [null, { id: 'x' }] } })).toEqual([]);
  });
});

describe('mapPersonInfo', () => {
  it('maps known-for department, gender, dates and birthplace', () => {
    const info = mapPersonInfo({
      known_for_department: 'Acting',
      gender: 2,
      birthday: '1975-04-07',
      deathday: '2024-01-02',
      place_of_birth: 'Осло, Норвегия',
    });
    expect(info).toEqual({
      knownFor: 'Актёрское мастерство',
      gender: 'Мужской',
      birthday: '07.04.1975',
      deathday: '02.01.2024',
      placeOfBirth: 'Осло, Норвегия',
    });
  });

  it('leaves missing or unknown values empty', () => {
    expect(mapPersonInfo({})).toEqual({
      knownFor: '',
      gender: '',
      birthday: '',
      deathday: '',
      placeOfBirth: '',
    });
    expect(mapPersonInfo({ gender: 1, known_for_department: 'Voice', birthday: 'bad' }).gender).toBe('Женский');
    expect(mapPersonInfo({ known_for_department: 'Voice' }).knownFor).toBe('');
    expect(mapPersonInfo({ birthday: 'bad' }).birthday).toBe('');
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

  it('requests /person/{id} with movie_credits,tv_credits and maps the body', async () => {
    const body = {
      name: 'X',
      profile_path: '/q.jpg',
      biography: 'Bio.',
      movie_credits: { cast: [{ id: 5, media_type: 'movie', title: 'M' }], crew: [] },
      tv_credits: { cast: [{ id: 6, media_type: 'tv', name: 'S', first_air_date: '2020-01-01' }] },
    };
    const { client, calls } = fakeClient(async () => body as unknown as TmdbResult);
    const { detail: p, stale } = await fetchPersonDetail(client, 287);
    expect(stale).toBe(false);
    expect(calls[0]).toEqual({
      path: '/person/287',
      params: { append_to_response: 'movie_credits,tv_credits' },
    });
    expect(p.credits.map((c) => c.chip.key)).toEqual(['tv:6', 'movie:5']);
    expect(p.name).toBe('X');
    expect(p.photo).toBe('https://image.tmdb.org/t/p/w342/q.jpg');
    expect(p.biography).toBe('Bio.');
  });

  it('propagates a rejected client', async () => {
    const { client } = fakeClient(async () => {
      throw new Error('tmdb:404');
    });
    await expect(fetchPersonDetail(client, 1)).rejects.toThrow('tmdb:404');
  });
});