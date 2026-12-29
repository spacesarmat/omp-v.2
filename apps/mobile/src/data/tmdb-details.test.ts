// tmdb-details tests (plan Task 1): pure helpers + fetch seam. Same style as
// parsersSearch.test.ts (real code, scripted fakes for the client seam).

import { describe, expect, it } from 'vitest';
import type { TmdbClient, TmdbResult } from '../../../client/src/tmdb/client';
import {
  chipRefFromKey,
  detailImageUrl,
  fetchMediaDetail,
  mapDetailInfo,
  mapSimilarChips,
  pickTrailerKey,
} from './tmdb-details';

describe('chipRefFromKey', () => {
  it('parses movie and tv keys', () => {
    expect(chipRefFromKey('movie:550')).toEqual({ kind: 'movie', id: 550 });
    expect(chipRefFromKey('tv:12')).toEqual({ kind: 'tv', id: 12 });
  });

  it('rejects keys that are not kind:id', () => {
    expect(chipRefFromKey('person:5')).toBeNull();
    expect(chipRefFromKey('movie:abc')).toBeNull();
    expect(chipRefFromKey('movie:')).toBeNull();
    expect(chipRefFromKey('x:1:2')).toBeNull();
    expect(chipRefFromKey('')).toBeNull();
  });
});

describe('detailImageUrl', () => {
  it('builds sized image.tmdb.org URLs', () => {
    expect(detailImageUrl('/abc.jpg', 'w780')).toBe(
      'https://image.tmdb.org/t/p/w780/abc.jpg',
    );
    expect(detailImageUrl('/abc.jpg', 'w342')).toBe(
      'https://image.tmdb.org/t/p/w342/abc.jpg',
    );
  });

  it('returns null for a null path', () => {
    expect(detailImageUrl(null, 'w780')).toBeNull();
  });
});

describe('mapDetailInfo (movie)', () => {
  const cast: Array<{ name: string; profile_path: string | null; character?: string }> =
    Array.from({ length: 12 }, (_, i) => ({
      name: 'Actor ' + String(i),
      profile_path: i === 11 ? '/last.jpg' : '/p' + String(i) + '.jpg',
      character: i % 2 === 0 ? 'Role ' + String(i) : undefined,
    }));
  cast[3] = { name: '', profile_path: null }; // empty name -> skipped

  const raw = {
    title: 'Бойцовский клуб',
    original_title: 'Fight Club',
    release_date: '1999-10-15',
    vote_average: 8.4,
    vote_count: 26000,
    genres: [{ id: 18, name: 'Драма' }, { id: 53, name: 'Триллер' }],
    runtime: 147,
    overview: 'Мы не работаем, мы живём.',
    poster_path: '/p.jpg',
    backdrop_path: '/b.jpg',
    credits: { cast },
  };

  it('maps the full movie detail', () => {
    const d = mapDetailInfo(raw, 'movie', 550);
    expect(d.kind).toBe('movie');
    expect(d.id).toBe(550);
    expect(d.title).toBe('Бойцовский клуб');
    expect(d.originalTitle).toBe('Fight Club');
    expect(d.year).toBe('1999');
    expect(d.date).toBe('1999-10-15');
    expect(d.rating).toBe('8.4');
    expect(d.voteCount).toBe(26000);
    expect(d.genres).toEqual(['Драма', 'Триллер']);
    expect(d.overview).toBe('Мы не работаем, мы живём.');
    expect(d.runtime).toBe('147 мин');
    expect(d.seasons).toBe('');
    expect(d.poster).toBe('https://image.tmdb.org/t/p/w342/p.jpg');
    expect(d.backdrop).toBe('https://image.tmdb.org/t/p/w780/b.jpg');
    expect(d.searchQuery).toBe('Fight Club');
  });

  it('caps cast at 10, skips empty names, keeps character null', () => {
    const d = mapDetailInfo(raw, 'movie', 550);
    // cast[3] has an empty name and is skipped; 12 records -> 11 valid -> cap 10
    expect(d.cast).toHaveLength(10);
    expect(d.cast[0]).toEqual({
      name: 'Actor 0',
      photo: 'https://image.tmdb.org/t/p/w342/p0.jpg',
      character: 'Role 0',
    });
    expect(d.cast[1]).toEqual({
      name: 'Actor 1',
      photo: 'https://image.tmdb.org/t/p/w342/p1.jpg',
      character: null,
    });
  });

  it('maps trailerKey and similar, excluding the current id', () => {
    const d = mapDetailInfo(
      {
        title: 'X',
        videos: {
          results: [
            { site: 'YouTube', type: 'Clip', key: 'c1' },
            { site: 'YouTube', type: 'Trailer', key: 't1' },
          ],
        },
        similar: {
          results: [
            { id: 550, media_type: 'movie', title: 'Self' },
            { id: 24, media_type: 'movie', title: 'Pulp Fiction' },
          ],
        },
      },
      'movie',
      550,
    );
    expect(d.trailerKey).toBe('t1');
    expect(d.similar.map((c) => c.key)).toEqual(['movie:24']);
  });

  it('falls back to defaults on an empty object', () => {
    const d = mapDetailInfo({}, 'movie', 1);
    expect(d.title).toBe('—');
    expect(d.originalTitle).toBe('—');
    expect(d.year).toBe('');
    expect(d.date).toBe('');
    expect(d.rating).toBe('');
    expect(d.voteCount).toBe(0);
    expect(d.genres).toEqual([]);
    expect(d.overview).toBe('');
    expect(d.runtime).toBe('');
    expect(d.seasons).toBe('');
    expect(d.poster).toBeNull();
    expect(d.backdrop).toBeNull();
    expect(d.cast).toEqual([]);
    expect(d.trailerKey).toBeNull();
    expect(d.similar).toEqual([]);
    expect(d.searchQuery).toBe('—');
  });
});

describe('mapDetailInfo (tv)', () => {
  it('maps tv fields: name title, episode runtime, seasons line', () => {
    const d = mapDetailInfo(
      {
        name: 'Тьма',
        original_name: 'Dark',
        first_air_date: '2017-09-01',
        vote_average: 8.4,
        vote_count: 12000,
        genres: [{ id: 9648, name: 'Детектив' }],
        episode_run_time: [45],
        number_of_seasons: 3,
        number_of_episodes: 24,
        overview: 'Семья.',
      },
      'tv',
      70523,
    );
    expect(d.title).toBe('Тьма');
    expect(d.originalTitle).toBe('Dark');
    expect(d.year).toBe('2017');
    expect(d.date).toBe('2017-09-01');
    expect(d.runtime).toBe('45 мин');
    expect(d.seasons).toBe('Сезонов: 3 · Эпизодов: 24');
    expect(d.searchQuery).toBe('Dark');
  });

  it('omits missing seasons/episodes segments', () => {
    const d = mapDetailInfo(
      { name: 'X', number_of_seasons: 3 },
      'tv',
      2,
    );
    expect(d.seasons).toBe('Сезонов: 3');
    const d2 = mapDetailInfo({ name: 'X', number_of_episodes: 10 }, 'tv', 3);
    expect(d2.seasons).toBe('Эпизодов: 10');
  });
});

describe('pickTrailerKey', () => {
  it('prefers a YouTube Trailer over any other YouTube video, any order', () => {
    expect(
      pickTrailerKey([
        { site: 'YouTube', type: 'Clip', key: 'c1' },
        { site: 'YouTube', type: 'Trailer', key: 't1' },
      ]),
    ).toBe('t1');
    expect(
      pickTrailerKey([
        { site: 'YouTube', type: 'Trailer', key: 't1' },
        { site: 'YouTube', type: 'Clip', key: 'c2' },
      ]),
    ).toBe('t1');
  });

  it('falls back to the first YouTube video of any type', () => {
    expect(
      pickTrailerKey([
        { site: 'Vimeo', type: 'Trailer', key: 'v1' },
        { site: 'YouTube', type: 'Teaser', key: 'y1' },
        { site: 'YouTube', type: 'Clip', key: 'y2' },
      ]),
    ).toBe('y1');
  });

  it('returns null on empty or garbage input', () => {
    expect(pickTrailerKey([])).toBeNull();
    expect(pickTrailerKey(null)).toBeNull();
    expect(pickTrailerKey('videos')).toBeNull();
    expect(pickTrailerKey({})).toBeNull();
    expect(pickTrailerKey({ results: 'nope' })).toBeNull();
    expect(pickTrailerKey([null, 42, 'x'])).toBeNull();
    // No usable key -> skipped, even when site/type match.
    expect(pickTrailerKey([{ site: 'YouTube', type: 'Trailer' }])).toBeNull();
    expect(
      pickTrailerKey([{ site: 'YouTube', type: 'Trailer', key: 7 }]),
    ).toBeNull();
  });
});

describe('mapSimilarChips', () => {
  it('maps chips via mapChip: kind from media_type, title, poster', () => {
    const chips = mapSimilarChips(
      {
        results: [
          {
            id: 7,
            media_type: 'movie',
            title: 'Матрица',
            release_date: '1999-03-31',
            poster_path: '/m.jpg',
          },
        ],
      },
      550,
    );
    expect(chips).toHaveLength(1);
    expect(chips[0]?.key).toBe('movie:7');
    expect(chips[0]?.kind).toBe('movie');
    expect(chips[0]?.title).toBe('Матрица');
    expect(chips[0]?.poster).toBe('https://image.tmdb.org/t/p/w342/m.jpg');
  });

  it('excludes the current id and dedupes by chip key', () => {
    const chips = mapSimilarChips(
      [
        { id: 550, media_type: 'movie', title: 'Self' },
        { id: 7, media_type: 'movie', title: 'A' },
        { id: 7, media_type: 'movie', title: 'A dup' },
      ],
      550,
    );
    expect(chips.map((c) => c.key)).toEqual(['movie:7']);
    expect(chips[0]?.title).toBe('A');
  });

  it('caps at 10 chips', () => {
    const results = Array.from({ length: 12 }, (_, i) => ({
      id: 100 + i,
      media_type: 'movie',
      title: 'T' + String(i),
    }));
    const chips = mapSimilarChips({ results }, 1);
    expect(chips).toHaveLength(10);
    expect(chips[9]?.key).toBe('movie:109');
  });

  it('falls back kind by field presence when media_type is absent', () => {
    const chips = mapSimilarChips(
      [
        { id: 2, name: 'Тьма', first_air_date: '2017-09-01' },
        { id: 3, title: 'Fight Club', release_date: '1999-10-15' },
      ],
      0,
    );
    expect(chips.map((c) => c.kind)).toEqual(['tv', 'movie']);
  });

  it('accepts a bare results array as well as an object wrapper', () => {
    const wrapped = mapSimilarChips(
      { results: [{ id: 8, media_type: 'movie', title: 'B' }] },
      1,
    );
    const bare = mapSimilarChips([{ id: 8, media_type: 'movie', title: 'B' }], 1);
    expect(bare.map((c) => c.key)).toEqual(wrapped.map((c) => c.key));
  });

  it('returns [] on garbage input', () => {
    expect(mapSimilarChips(null, 1)).toEqual([]);
    expect(mapSimilarChips('similar', 1)).toEqual([]);
    expect(mapSimilarChips({}, 1)).toEqual([]);
    expect(mapSimilarChips([null, 42, { id: 'x' }], 1)).toEqual([]);
  });

  it('skips a string vote_count with string vote_average; keeps numeric and valid string counts', () => {
    // CodeRabbit PR #94 follow-up 5088276426: vote_count "1" passes mapChip's
    // gate via coercion and "8.4".toFixed throws; the guard must coerce too.
    const chips = mapSimilarChips(
      [
        {
          id: 7,
          media_type: 'movie',
          title: 'Bad',
          vote_count: '1',
          vote_average: '8.4',
        },
        { id: 8, media_type: 'movie', title: 'Num', vote_count: 2, vote_average: 6.6 },
        { id: 9, media_type: 'movie', title: 'StrCount', vote_count: '3', vote_average: 5 },
      ],
      0,
    );
    expect(chips.map((c) => c.key)).toEqual(['movie:8', 'movie:9']);
  });
});

describe('fetchMediaDetail', () => {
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

  it('requests /{kind}/{id} with append_to_response=credits,videos,similar and maps the body', async () => {
    const body = {
      title: 'X',
      release_date: '2000-01-01',
      vote_count: 5,
      vote_average: 7,
      videos: { results: [{ site: 'YouTube', type: 'Trailer', key: 't9' }] },
      similar: { results: [{ id: 42, media_type: 'movie', title: 'Y' }] },
    };
    const { client, calls } = fakeClient(async () => body as unknown as TmdbResult);
    const d = await fetchMediaDetail(client, 'movie', 550);
    expect(calls[0]).toEqual({
      path: '/movie/550',
      params: { append_to_response: 'credits,videos,similar' },
    });
    expect(d.title).toBe('X');
    expect(d.rating).toBe('7.0');
    expect(d.trailerKey).toBe('t9');
    expect(d.similar.map((c) => c.key)).toEqual(['movie:42']);
  });

  it('propagates a rejected client', async () => {
    const { client } = fakeClient(async () => {
      throw new Error('tmdb:404');
    });
    await expect(fetchMediaDetail(client, 'tv', 1)).rejects.toThrow('tmdb:404');
  });
});