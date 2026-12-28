// Pure-logic tests for the mobile catalog hero/rows foundation (redesign
// Task 1): hero chip picking, rotation index, row grouping. Same style as
// tmdb-details.test.ts (real code, no RN runtime).

import { describe, expect, it } from 'vitest';
import type { Chip } from '../../../client/src/tmdb/catalog';
import { buildRows, nextHeroIndex, pickHeroChips } from './catalog-hero';

const chip = (key: string): Chip => ({
  key,
  kind: key.startsWith('tv:') ? 'tv' : 'movie',
  title: key,
  year: '',
  date: '',
  rawDate: '',
  watching: '',
  rating: '',
  poster: null,
  gradient: '',
});

const chips = (...keys: string[]): Chip[] => keys.map(chip);

describe('pickHeroChips', () => {
  it('returns the first `count` chips, order preserved', () => {
    expect(pickHeroChips(chips('movie:1', 'movie:2', 'movie:3'), 2)).toEqual(
      chips('movie:1', 'movie:2'),
    );
  });

  it('dedupes by key, keeping the first occurrence', () => {
    expect(
      pickHeroChips(chips('movie:1', 'tv:9', 'movie:1', 'movie:2'), 5),
    ).toEqual(chips('movie:1', 'tv:9', 'movie:2'));
  });

  it('caps the result at 5 even when count is larger', () => {
    const many = chips(
      'movie:1', 'movie:2', 'movie:3', 'movie:4',
      'movie:5', 'movie:6', 'movie:7', 'movie:8',
    );
    expect(pickHeroChips(many, 8)).toHaveLength(5);
  });

  it('returns [] for empty input', () => {
    expect(pickHeroChips([], 3)).toEqual([]);
  });
});

describe('nextHeroIndex', () => {
  it('advances 0 -> 1', () => {
    expect(nextHeroIndex(0, 3)).toBe(1);
  });

  it('wraps the last index back to 0', () => {
    expect(nextHeroIndex(2, 3)).toBe(0);
  });

  it('returns 0 when length is <= 0', () => {
    expect(nextHeroIndex(0, 0)).toBe(0);
    expect(nextHeroIndex(1, -2)).toBe(0);
  });
});

describe('buildRows', () => {
  it('returns [] for empty input', () => {
    expect(buildRows([], 4)).toEqual([]);
  });

  it('drops a trailing tail smaller than half a row (< rowSize/2)', () => {
    // 13 chips, rowSize 4 -> rows 4+4+4, tail 1 < 2 dropped.
    const many = chips(
      ...Array.from({ length: 13 }, (_, i) => 'movie:' + String(i)),
    );
    expect(buildRows(many, 4)).toEqual([
      chips('movie:0', 'movie:1', 'movie:2', 'movie:3'),
      chips('movie:4', 'movie:5', 'movie:6', 'movie:7'),
      chips('movie:8', 'movie:9', 'movie:10', 'movie:11'),
    ]);
  });

  it('keeps a trailing tail >= rowSize/2', () => {
    // 11 chips, rowSize 4 -> rows 4+4+3, tail 3 >= 2 kept.
    const many = chips(
      ...Array.from({ length: 11 }, (_, i) => 'movie:' + String(i)),
    );
    expect(buildRows(many, 4)).toEqual([
      chips('movie:0', 'movie:1', 'movie:2', 'movie:3'),
      chips('movie:4', 'movie:5', 'movie:6', 'movie:7'),
      chips('movie:8', 'movie:9', 'movie:10'),
    ]);
  });

  it('keeps a tail exactly equal to rowSize/2 (boundary >=)', () => {
    // 10 chips, rowSize 4 -> rows 4+4+2, tail 2 === 2 kept.
    const many = chips(
      ...Array.from({ length: 10 }, (_, i) => 'movie:' + String(i)),
    );
    expect(buildRows(many, 4)).toEqual([
      chips('movie:0', 'movie:1', 'movie:2', 'movie:3'),
      chips('movie:4', 'movie:5', 'movie:6', 'movie:7'),
      chips('movie:8', 'movie:9'),
    ]);
  });

  it('returns [] for a non-positive rowSize (guard, no rows possible)', () => {
    expect(buildRows(chips('movie:1'), 0)).toEqual([]);
  });

  it('keepShortTail=true keeps a below-threshold tail exactly once', () => {
    // 13 chips, rowSize 4 -> 4+4+4+1; tail 1 < 2 would be dropped by
    // default, keepShortTail keeps it once (loop ends after the slice).
    const many = chips(
      ...Array.from({ length: 13 }, (_, i) => 'movie:' + String(i)),
    );
    expect(buildRows(many, 4, true)).toEqual([
      chips('movie:0', 'movie:1', 'movie:2', 'movie:3'),
      chips('movie:4', 'movie:5', 'movie:6', 'movie:7'),
      chips('movie:8', 'movie:9', 'movie:10', 'movie:11'),
      chips('movie:12'),
    ]);
  });

  it('keepShortTail=true with an above-threshold tail matches the default', () => {
    // 11 chips, rowSize 4 -> 4+4+3; tail 3 >= 2 is kept either way, and
    // the kept-tail branch must not duplicate it.
    const many = chips(
      ...Array.from({ length: 11 }, (_, i) => 'movie:' + String(i)),
    );
    expect(buildRows(many, 4, true)).toEqual([
      chips('movie:0', 'movie:1', 'movie:2', 'movie:3'),
      chips('movie:4', 'movie:5', 'movie:6', 'movie:7'),
      chips('movie:8', 'movie:9', 'movie:10'),
    ]);
  });

  it('keepShortTail=false reproduces the default drop behaviour', () => {
    // Explicit false must equal the existing default path (13 chips,
    // rowSize 4 -> tail 1 dropped, 3 full rows).
    const many = chips(
      ...Array.from({ length: 13 }, (_, i) => 'movie:' + String(i)),
    );
    expect(buildRows(many, 4, false)).toEqual([
      chips('movie:0', 'movie:1', 'movie:2', 'movie:3'),
      chips('movie:4', 'movie:5', 'movie:6', 'movie:7'),
      chips('movie:8', 'movie:9', 'movie:10', 'movie:11'),
    ]);
  });
});