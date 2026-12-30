import { describe, expect, it } from 'vitest';
import { decadeRange, parseYearRange } from './year-range';

describe('parseYearRange', () => {
  it('parses a single year as a from=to range', () => {
    expect(parseYearRange('1999')).toEqual({ from: 1999, to: 1999 });
    expect(parseYearRange(' 2007 ')).toEqual({ from: 2007, to: 2007 });
  });

  it('parses a range with a hyphen and optional spaces', () => {
    expect(parseYearRange('1995-2000')).toEqual({ from: 1995, to: 2000 });
    expect(parseYearRange('1995 - 2000')).toEqual({ from: 1995, to: 2000 });
  });

  it('accepts en dash and em dash separators (CodeRabbit PR #95)', () => {
    expect(parseYearRange('1995\u20132000')).toEqual({ from: 1995, to: 2000 });
    expect(parseYearRange('1995\u20142000')).toEqual({ from: 1995, to: 2000 });
  });

  it('swaps a reversed range', () => {
    expect(parseYearRange('2000-1995')).toEqual({ from: 1995, to: 2000 });
  });

  it('rejects bad input and out-of-range years', () => {
    expect(parseYearRange('')).toBeNull();
    expect(parseYearRange('19')).toBeNull();
    expect(parseYearRange('99')).toBeNull();
    expect(parseYearRange('19999')).toBeNull();
    expect(parseYearRange('abcd')).toBeNull();
    expect(parseYearRange('1995-')).toBeNull();
    expect(parseYearRange('1995-2000-2005')).toBeNull();
    expect(parseYearRange('1800')).toBeNull();
    expect(parseYearRange('3000')).toBeNull();
  });
});

describe('decadeRange', () => {
  it('maps a decade to its ten-year window', () => {
    expect(decadeRange(2020)).toEqual({ from: 2020, to: 2029 });
  });
});
