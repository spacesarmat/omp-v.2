import { describe, expect, it } from 'vitest';
import { UserDataError } from './errors.js';
import {
  assertValidFileIndex,
  assertValidSizeBytes,
  normalizeInfohash,
} from './dedupe.js';

describe('dedupe (task 2.6: infohash normalization and validation)', () => {
  it('normalizes 40-char hex infohashes to the canonical lowercase form', () => {
    const hex = '0123456789abcdef0123456789abcdef01234567';
    expect(normalizeInfohash(hex)).toBe(hex);
    expect(normalizeInfohash(hex.toUpperCase())).toBe(hex);
    expect(normalizeInfohash(`  ${hex}  `)).toBe(hex);
  });

  it('decodes 32-char base32 infohashes (magnet form) to canonical hex', () => {
    // 20 zero bytes <-> 32 'A' chars (RFC 4648 base32).
    expect(normalizeInfohash('A'.repeat(32))).toBe('0'.repeat(40));
    // Last bit set: byte[19] = 0x01 -> hex ...01, base32 ...B.
    expect(normalizeInfohash(`${'A'.repeat(31)}B`)).toBe(
      `${'0'.repeat(39)}1`,
    );
  });

  it('rejects invalid infohashes (wrong length, invalid characters)', () => {
    const bad = [
      '',
      '   ',
      '0'.repeat(39), // too short for hex
      '0'.repeat(41), // too long for hex
      'g'.repeat(40), // not hex
      `${'0'.repeat(39)}z`,
      'A'.repeat(31), // too short for base32
      'A'.repeat(33), // too long for base32
      '0'.repeat(32), // digits are invalid in base32
      `${'A'.repeat(20)}1TA${'A'.repeat(9)}`, // contains invalid char '1'
    ];
    for (const value of bad) {
      expect(() => normalizeInfohash(value)).toThrow(UserDataError);
    }
  });

  it('validates fileIndex: integer >= 0 (undefined means "not provided")', () => {
    expect(() => assertValidFileIndex(undefined)).not.toThrow();
    expect(() => assertValidFileIndex(0)).not.toThrow();
    expect(() => assertValidFileIndex(7)).not.toThrow();
    expect(() => assertValidFileIndex(-1)).toThrow(UserDataError);
    expect(() => assertValidFileIndex(1.5)).toThrow(UserDataError);
    expect(() => assertValidFileIndex(Number.NaN)).toThrow(UserDataError);
  });

  it('validates sizeBytes: integer >= 0', () => {
    expect(() => assertValidSizeBytes(0)).not.toThrow();
    expect(() => assertValidSizeBytes(1_000_000_000)).not.toThrow();
    expect(() => assertValidSizeBytes(-1)).toThrow(UserDataError);
    expect(() => assertValidSizeBytes(1.5)).toThrow(UserDataError);
    expect(() => assertValidSizeBytes(Number.NaN)).toThrow(UserDataError);
  });
});