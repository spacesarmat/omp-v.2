// compareDecimalStrings tests (ADR-030 slice 2, WP1): the string-based
// implementation is checked against a BigInt reference oracle - BigInt is
// allowed in tests.
import { describe, expect, it } from 'vitest';
import { compareDecimalStrings } from './decimal.js';

function refCompare(a: string, b: string): number {
  const x = BigInt(a);
  const y = BigInt(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

/** Random decimal string of `len` digits; no leading zero (len===1: '0'..'9'). */
function randomDecimal(len: number): string {
  const first = len === 1 ? Math.floor(Math.random() * 10) : 1 + Math.floor(Math.random() * 9);
  let s = String(first);
  for (let i = 1; i < len; i += 1) {
    s += String(Math.floor(Math.random() * 10));
  }
  return s;
}

describe('compareDecimalStrings', () => {
  it('matches BigInt reference on random decimal strings', () => {
    for (let i = 0; i < 2000; i += 1) {
      const a = randomDecimal(1 + Math.floor(Math.random() * 25));
      const b = randomDecimal(1 + Math.floor(Math.random() * 25));
      expect(compareDecimalStrings(a, b)).toBe(refCompare(a, b));
    }
  });

  it('handles equal strings, leading zeros, length differences', () => {
    expect(compareDecimalStrings('0', '0')).toBe(0);
    expect(compareDecimalStrings('007', '7')).toBe(0);
    expect(compareDecimalStrings('99', '100')).toBe(-1);
    expect(compareDecimalStrings('100', '99')).toBe(1);
  });

  it('handles very long epochs (year 9999+ ms scale)', () => {
    expect(compareDecimalStrings('253402300799999', '253402300800000')).toBe(-1);
    expect(compareDecimalStrings('99999999999999999999999', '100000000000000000000000')).toBe(-1);
  });

  it('throws a plain Error on invalid input (empty or non-digit)', () => {
    expect(() => compareDecimalStrings('', '1')).toThrow(Error);
    expect(() => compareDecimalStrings('1', '')).toThrow(Error);
    expect(() => compareDecimalStrings('12a', '12')).toThrow(Error);
    expect(() => compareDecimalStrings('-1', '1')).toThrow(Error);
    expect(() => compareDecimalStrings('1.5', '1')).toThrow(Error);
  });
});
