import { describe, expect, it } from 'vitest';
import type { Chip } from '../../../client/src/tmdb/catalog';
import { genreNames, withGenreIds } from './chip-genres';

const chip = {
  key: 'tv:1',
  kind: 'tv',
  title: 'Тест',
  year: '2026',
  date: '',
  rawDate: '',
  watching: '0',
  rating: '8.0',
  poster: null,
  gradient: 'g1',
} as Chip;

describe('withGenreIds / genreNames', () => {
  it('attaches numeric genre_ids and maps them to names in order', () => {
    const c = withGenreIds(chip, { genre_ids: [18, 80, 18, 999] });
    expect(c.genreIds).toEqual([18, 80, 18, 999]);
    const names = genreNames(c, [
      { id: 18, name: 'драма' },
      { id: 80, name: 'криминал' },
    ]);
    expect(names).toEqual(['драма', 'криминал']);
  });

  it('returns the chip unchanged without genre_ids', () => {
    expect(withGenreIds(chip, {}).genreIds).toBeUndefined();
    expect(withGenreIds(chip, { genre_ids: 'x' }).genreIds).toBeUndefined();
    expect(withGenreIds(chip, { genre_ids: [] }).genreIds).toBeUndefined();
    expect(genreNames(chip, [{ id: 18, name: 'драма' }])).toEqual([]);
  });

  it('skips unknown ids and works with an empty genre list', () => {
    const c = withGenreIds(chip, { genre_ids: [500] });
    expect(genreNames(c, [{ id: 18, name: 'драма' }])).toEqual([]);
    expect(genreNames(withGenreIds(chip, { genre_ids: [18] }), [])).toEqual([]);
  });
});
