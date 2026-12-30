// tmdb-collection tests (owner 2026-12-30: collections like TMDB): pins the
// /collection/{id} mapping - name/overview/image URLs, parts mapped through
// mapChip, dedupe by chip key, oldest première first with undated parts last,
// rating sort for the screen toggle, and garbage-safe defaults.
import { describe, expect, it } from 'vitest';
import { mapCollection, sortCollectionParts } from './tmdb-collection';

describe('mapCollection', () => {
  it('maps name, overview and image URLs', () => {
    const detail = mapCollection(
      {
        id: 726871,
        name: 'Дюна: Коллекция',
        overview: 'Все части Дюны.',
        poster_path: '/p.jpg',
        backdrop_path: '/b.jpg',
        parts: [],
      },
      726871,
    );
    expect(detail.id).toBe(726871);
    expect(detail.name).toBe('Дюна: Коллекция');
    expect(detail.overview).toBe('Все части Дюны.');
    expect(detail.poster).toBe('https://image.tmdb.org/t/p/w342/p.jpg');
    expect(detail.backdrop).toBe('https://image.tmdb.org/t/p/w780/b.jpg');
    expect(detail.parts).toEqual([]);
  });

  it('maps parts to movie chips, dedupes and sorts by release date (undated last)', () => {
    const detail = mapCollection(
      {
        name: 'Дюна: Коллекция',
        parts: [
          { id: 2, title: 'Дюна: Часть вторая', release_date: '2024-02-27', vote_average: 8.1, vote_count: 100, poster_path: '/2.jpg' },
          { id: 3, title: 'Дюна: Мессия', release_date: '', vote_average: 0, vote_count: 0, poster_path: null },
          { id: 1, title: 'Дюна', release_date: '2021-09-15', vote_average: 7.8, vote_count: 200, poster_path: '/1.jpg' },
          { id: 1, title: 'Дюна (дубль)', release_date: '2021-09-15' },
        ],
      },
      726871,
    );
    expect(detail.parts.map((p) => p.key)).toEqual(['movie:1', 'movie:2', 'movie:3']);
    expect(detail.parts.every((p) => p.kind === 'movie')).toBe(true);
    expect(detail.parts[0]?.title).toBe('Дюна');
    expect(detail.parts[1]?.year).toBe('2024');
    expect(detail.parts[1]?.rating).toBe('8.1');
    expect(detail.parts[2]?.rating).toBe('');
  });

  it('sortCollectionParts: keeps date order and sorts by rating (unrated last, ties by date)', () => {
    const detail = mapCollection(
      {
        name: 'Коллекция',
        parts: [
          { id: 1, title: 'A', release_date: '2001-01-01', vote_average: 6.0, vote_count: 10 },
          { id: 2, title: 'B', release_date: '2005-01-01', vote_average: 8.5, vote_count: 10 },
          { id: 3, title: 'C', release_date: '2010-01-01', vote_average: 8.5, vote_count: 10 },
          { id: 4, title: 'D', release_date: '2015-01-01', vote_average: 0 },
        ],
      },
      9,
    );
    expect(sortCollectionParts(detail.parts, 'date').map((p) => p.key)).toEqual([
      'movie:1',
      'movie:2',
      'movie:3',
      'movie:4',
    ]);
    expect(sortCollectionParts(detail.parts, 'rating').map((p) => p.key)).toEqual([
      'movie:2',
      'movie:3',
      'movie:1',
      'movie:4',
    ]);
    // The original array is not mutated.
    expect(detail.parts.map((p) => p.key)).toEqual(['movie:1', 'movie:2', 'movie:3', 'movie:4']);
  });

  it('garbage-safe: non-object body yields placeholder defaults', () => {
    const detail = mapCollection(null, 5);
    expect(detail).toEqual({
      id: 5,
      name: '-',
      overview: '',
      poster: null,
      backdrop: null,
      parts: [],
    });
    expect(mapCollection({ name: 'X', parts: [{ title: 'no id' }, 'bad', null] }, 6).parts).toEqual([]);
  });
});
