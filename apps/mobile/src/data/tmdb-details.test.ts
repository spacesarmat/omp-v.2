// tmdb-details tests (plan Task 1): pure helpers + fetch seam. Same style as
// parsersSearch.test.ts (real code, scripted fakes for the client seam).

import { describe, expect, it } from 'vitest';
import type { TmdbClient, TmdbResult } from '../../../client/src/tmdb/client';
import {
  chipRefFromKey,
  detailImageUrl,
  fetchMediaDetail,
  fetchSeasonEpisodes,
  formatAirDate,
  formatDuration,
  formatSeasonsEpisodes,
  formatVoteCount,
  isFutureAirDate,
  mapCollectionRef,
  mapDetailInfo,
  mapSeasonEpisodes,
  mapSimilarChips,
  mapStatus,
  mapStatusTone,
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
    expect(d.seasonCount).toBe(0);
    expect(d.episodeCount).toBe(0);
    expect(d.poster).toBe('https://image.tmdb.org/t/p/w342/p.jpg');
    expect(d.backdrop).toBe('https://image.tmdb.org/t/p/w780/b.jpg');
    expect(d.searchQuery).toBe('Fight Club');
  });

  it('caps cast at 10, skips empty names, keeps character null', () => {
    const d = mapDetailInfo(raw, 'movie', 550);
    // cast[3] has an empty name and is skipped; 12 records -> 11 valid -> cap 10
    expect(d.cast).toHaveLength(10);
    expect(d.cast[0]).toEqual({
      id: null,
      name: 'Actor 0',
      photo: 'https://image.tmdb.org/t/p/w342/p0.jpg',
      character: 'Role 0',
    });
    expect(d.cast[1]).toEqual({
      id: null,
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

  it('maps cast ids and genre items with ids (design pass 2026-12-29)', () => {
    const d = mapDetailInfo(
      {
        title: 'X',
        genres: [{ id: 18, name: 'Драма' }, { name: 'Без id' }, { id: 53, name: 'Триллер' }],
        credits: { cast: [{ id: 42, name: 'Actor', profile_path: null, character: 'Hero' }] },
      },
      'movie',
      1,
    );
    expect(d.cast[0]?.id).toBe(42);
    expect(d.genres).toEqual(['Драма', 'Без id', 'Триллер']);
    expect(d.genreItems).toEqual([
      { id: 18, name: 'Драма' },
      { id: 53, name: 'Триллер' },
    ]);
  });

  it('falls back to defaults on an empty object', () => {
    const d = mapDetailInfo({}, 'movie', 1);
    expect(d.title).toBe('-');
    expect(d.originalTitle).toBe('-');
    expect(d.year).toBe('');
    expect(d.date).toBe('');
    expect(d.rating).toBe('');
    expect(d.voteCount).toBe(0);
    expect(d.status).toBe('');
    expect(d.statusTone).toBeNull();
    expect(d.genres).toEqual([]);
    expect(d.genreItems).toEqual([]);
    expect(d.seasonsList).toEqual([]);
    expect(d.overview).toBe('');
    expect(d.runtime).toBe('');
    expect(d.seasonCount).toBe(0);
    expect(d.episodeCount).toBe(0);
    expect(d.poster).toBeNull();
    expect(d.backdrop).toBeNull();
    expect(d.cast).toEqual([]);
    expect(d.trailerKey).toBeNull();
    expect(d.similar).toEqual([]);
    expect(d.searchQuery).toBe('-');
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
    expect(d.seasonCount).toBe(3);
    expect(d.episodeCount).toBe(24);
    expect(d.searchQuery).toBe('Dark');
  });

  it('maps the season list sorted by number, skipping specials (season 0)', () => {
    const d = mapDetailInfo(
      {
        name: 'X',
        seasons: [
          { season_number: 2, name: 'Сезон 2', episode_count: 8, air_date: '2027-01-01' },
          { season_number: 0, name: 'Спецвыпуски', episode_count: 2 },
          { season_number: 1, name: 'Сезон 1', episode_count: 8, air_date: '2026-01-01' },
          { season_number: 'x', episode_count: 1 },
        ],
      },
      'tv',
      10,
    );
    expect(d.seasonsList).toEqual([
      { seasonNumber: 1, name: 'Сезон 1', episodeCount: 8, year: '2026' },
      { seasonNumber: 2, name: 'Сезон 2', episodeCount: 8, year: '2027' },
    ]);
    // Movies never carry a season list, even if the body has one.
    expect(mapDetailInfo({ seasons: [{ season_number: 1, name: 'S1' }] }, 'movie', 1).seasonsList).toEqual([]);
  });

  it('keeps missing season/episode counts at zero', () => {
    const d = mapDetailInfo(
      { name: 'X', number_of_seasons: 3 },
      'tv',
      2,
    );
    expect(d.seasonCount).toBe(3);
    expect(d.episodeCount).toBe(0);
    const d2 = mapDetailInfo({ name: 'X', number_of_episodes: 10 }, 'tv', 3);
    expect(d2.seasonCount).toBe(0);
    expect(d2.episodeCount).toBe(10);
  });

  it('averages episode_run_time for the series runtime', () => {
    const d = mapDetailInfo({ name: 'X', episode_run_time: [40, 50, 0] }, 'tv', 4);
    expect(d.runtime).toBe('45 мин');
  });

  it('formats seasons/episodes with Russian plurals', () => {
    expect(formatSeasonsEpisodes(2, 16)).toBe('2 сезона · 16 серий');
    expect(formatSeasonsEpisodes(1, 1)).toBe('1 сезон · 1 серия');
    expect(formatSeasonsEpisodes(5, 11)).toBe('5 сезонов · 11 серий');
    expect(formatSeasonsEpisodes(0, 0)).toBe('');
  });
});

describe('mapCollectionRef', () => {
  it('maps belongs_to_collection to id, name and poster URL', () => {
    expect(mapCollectionRef({ id: 726871, name: 'Дюна: Коллекция', poster_path: '/c.jpg' })).toEqual({
      id: 726871,
      name: 'Дюна: Коллекция',
      poster: 'https://image.tmdb.org/t/p/w342/c.jpg',
    });
  });

  it('returns null without a positive id or a name', () => {
    expect(mapCollectionRef(null)).toBeNull();
    expect(mapCollectionRef({ id: 0, name: 'X' })).toBeNull();
    expect(mapCollectionRef({ id: 5 })).toBeNull();
    expect(mapCollectionRef({ id: 5, name: '', poster_path: null })).toBeNull();
  });
});

describe('mapStatus', () => {
  it('maps TV statuses to fixed Russian labels', () => {
    expect(mapStatus('tv', 'Returning Series')).toBe('Снимается');
    expect(mapStatus('tv', 'Ended')).toBe('Завершён');
    expect(mapStatus('tv', 'Canceled')).toBe('Закрыт');
    expect(mapStatus('tv', 'In Production')).toBe('В производстве');
    expect(mapStatus('tv', 'Planned')).toBe('Запланирован');
    expect(mapStatus('tv', 'Pilot')).toBe('Пилот');
  });

  it('maps movie statuses, Canceled is «Отменён» for films', () => {
    expect(mapStatus('movie', 'Released')).toBe('Вышел');
    expect(mapStatus('movie', 'Post Production')).toBe('Постпродакшн');
    expect(mapStatus('movie', 'Canceled')).toBe('Отменён');
    expect(mapStatus('movie', 'Rumored')).toBe('Слухи');
  });

  it('returns empty string for unknown or absent values (upstream text never shown)', () => {
    expect(mapStatus('tv', '')).toBe('');
    expect(mapStatus('tv', 'Some Upstream Text')).toBe('');
    expect(mapStatus('movie', 'Returning Series')).toBe('');
  });

  it('mapStatusTone: active = ok, closed/cancelled = danger, rest = neutral', () => {
    expect(mapStatusTone('tv', 'Returning Series')).toBe('ok');
    expect(mapStatusTone('tv', 'In Production')).toBe('ok');
    expect(mapStatusTone('tv', 'Pilot')).toBe('ok');
    expect(mapStatusTone('tv', 'Canceled')).toBe('danger');
    expect(mapStatusTone('movie', 'Canceled')).toBe('danger');
    expect(mapStatusTone('tv', 'Ended')).toBe('neutral');
    expect(mapStatusTone('movie', 'Released')).toBe('neutral');
    expect(mapStatusTone('movie', 'Post Production')).toBe('neutral');
    expect(mapStatusTone('tv', 'Planned')).toBe('neutral');
    expect(mapStatusTone('movie', 'Rumored')).toBe('neutral');
    // Unknown/empty -> null (no chip, no tone).
    expect(mapStatusTone('tv', '')).toBeNull();
    expect(mapStatusTone('tv', 'Some Upstream Text')).toBeNull();
    expect(mapStatusTone('movie', 'Returning Series')).toBeNull();
  });

  it('mapDetailInfo carries the status label and tone from the same table', () => {
    const tv = mapDetailInfo({ name: 'X', status: 'Canceled' }, 'tv', 1);
    expect(tv.status).toBe('Закрыт');
    expect(tv.statusTone).toBe('danger');
    const movie = mapDetailInfo({ title: 'Y', status: 'Released' }, 'movie', 2);
    expect(movie.status).toBe('Вышел');
    expect(movie.statusTone).toBe('neutral');
    const unknown = mapDetailInfo({ title: 'Z', status: 'Nope' }, 'movie', 3);
    expect(unknown.status).toBe('');
    expect(unknown.statusTone).toBeNull();
  });
});

describe('formatVoteCount', () => {
  it('formats counts below 1000, thousands and millions', () => {
    expect(formatVoteCount(0)).toBe('');
    expect(formatVoteCount(7)).toBe('7');
    expect(formatVoteCount(999)).toBe('999');
    expect(formatVoteCount(1234)).toBe('1,2 тыс.');
    expect(formatVoteCount(8000)).toBe('8,0 тыс.');
    expect(formatVoteCount(26000)).toBe('26 тыс.');
    expect(formatVoteCount(999_600)).toBe('1,0 млн');
    expect(formatVoteCount(1_500_000)).toBe('1,5 млн');
    expect(formatVoteCount(15_000_000)).toBe('15 млн');
  });
});

describe('mapSeasonEpisodes / fetchSeasonEpisodes', () => {
  it('maps episode rows sorted by number and formats runtime', () => {
    const episodes = mapSeasonEpisodes({
      episodes: [
        { episode_number: 2, name: 'Two', air_date: '2026-01-08', runtime: 52 },
        { episode_number: 1, name: '', air_date: '2026-01-01', runtime: 0 },
        { name: 'No number' },
      ],
    });
    expect(episodes).toEqual([
      { episodeNumber: 1, name: '', airDate: '2026-01-01', runtime: '' },
      { episodeNumber: 2, name: 'Two', airDate: '2026-01-08', runtime: '52 мин' },
    ]);
    expect(mapSeasonEpisodes(null)).toEqual([]);
    expect(mapSeasonEpisodes({ episodes: 'nope' })).toEqual([]);
  });

  it('requests /tv/{id}/season/{n} and maps the body', async () => {
    const calls: Array<{ path: string; params?: Record<string, string | number> }> = [];
    const client: TmdbClient = {
      get: async (path, params) => {
        calls.push({ path, params });
        return {
          episodes: [{ episode_number: 1, name: 'One', air_date: '2026-01-01', runtime: 45 }],
        } as unknown as TmdbResult;
      },
      checkKey: async () => true,
    };
    const { episodes, stale } = await fetchSeasonEpisodes(client, 99, 2);
    expect(stale).toBe(false);
    expect(calls).toEqual([{ path: '/tv/99/season/2', params: undefined }]);
    expect(episodes).toHaveLength(1);
    expect(episodes[0]?.runtime).toBe('45 мин');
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
    const { detail: d, stale } = await fetchMediaDetail(client, 'movie', 550);
    expect(stale).toBe(false);
    expect(calls[0]).toEqual({
      path: '/movie/550',
      params: { append_to_response: 'credits,videos,similar' },
    });
    expect(d.title).toBe('X');
    expect(d.rating).toBe('7.0');
    expect(d.trailerKey).toBe('t9');
    expect(d.similar.map((c) => c.key)).toEqual(['movie:42']);
  });

  it('propagates stale=true from the client result', async () => {
    const body = { id: 550, title: 'X', stale: true };
    const { client } = fakeClient(async () => body as unknown as TmdbResult);
    const res = await fetchMediaDetail(client, 'movie', 550);
    expect(res.stale).toBe(true);
    expect(res.detail.id).toBe(550);
  });

  it('propagates a rejected client', async () => {
    const { client } = fakeClient(async () => {
      throw new Error('tmdb:404');
    });
    await expect(fetchMediaDetail(client, 'tv', 1)).rejects.toThrow('tmdb:404');
  });
});

describe('formatAirDate', () => {
  it('turns a valid ISO date into DD.MM.YYYY', () => {
    expect(formatAirDate('2026-03-09')).toBe('09.03.2026');
  });

  it('returns empty for empty or malformed dates', () => {
    expect(formatAirDate('')).toBe('');
    expect(formatAirDate('2026-3-9')).toBe('');
    expect(formatAirDate('09.03.2026')).toBe('');
  });
});

describe('formatDuration', () => {
  it('formats XXч.YYм, and minutes only under an hour', () => {
    expect(formatDuration('85 мин')).toBe('01ч.25м');
    expect(formatDuration('120 мин')).toBe('02ч.00м');
    expect(formatDuration('147 мин')).toBe('02ч.27м');
    expect(formatDuration('45 мин')).toBe('45м');
    expect(formatDuration('7 мин')).toBe('7м');
  });

  it('returns unrecognised input unchanged', () => {
    expect(formatDuration('')).toBe('');
    expect(formatDuration('N/A')).toBe('N/A');
  });
});

describe('isFutureAirDate', () => {
  const now = new Date(2026, 11, 29, 15, 0, 0); // local 2026-12-29 15:00

  it('is true only for dates after today', () => {
    expect(isFutureAirDate('2026-12-30', now)).toBe(true);
    expect(isFutureAirDate('2027-01-01', now)).toBe(true);
  });

  it('is false for today, past and unknown dates', () => {
    expect(isFutureAirDate('2026-12-29', now)).toBe(false);
    expect(isFutureAirDate('2026-12-28', now)).toBe(false);
    expect(isFutureAirDate('', now)).toBe(false);
    expect(isFutureAirDate('2026-12-xx', now)).toBe(false);
  });
});