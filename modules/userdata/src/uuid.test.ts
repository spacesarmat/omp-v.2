// UUIDv7 generator tests (ADR-030 D4.1/F3, phase 1 Task 1).
import { describe, expect, it, vi } from 'vitest';
import { UserDataError } from './errors.js';
import {
  createUuid7,
  defaultUuid7,
  resolveCsprngSource,
} from './uuid.js';
import type { UuidRandomSource } from './uuid.js';

const UUID7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const FIXED_MS = 1700000000000;

/** Deterministic CSPRNG stand-in: LCG fill, seeded per factory call. */
function seededSource(seed: number): UuidRandomSource {
  let s = (seed >>> 0) || 1;
  return (dest: Uint8Array) => {
    for (let i = 0; i < dest.length; i += 1) {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      dest[i] = (s >>> 24) & 0xff;
    }
  };
}

/** Constant-byte source: monotonicity must come from the counter, not randomness. */
const constantSource: UuidRandomSource = (dest) => {
  dest.fill(0x5a);
};

/** First 48 bits (unix_ts_ms, big-endian) of a UUIDv7 hex string. */
function decodedTsMs(id: string): number {
  return parseInt(id.replace(/-/g, '').slice(0, 12), 16);
}

describe('createUuid7', () => {
  it('emits RFC 9562 UUIDv7 shape (version 7, variant 10xx)', () => {
    const gen = createUuid7({ randomSource: seededSource(7), now: () => FIXED_MS });
    for (let i = 0; i < 100; i += 1) {
      expect(gen()).toMatch(UUID7_RE);
    }
  });

  it('encodes the injected clock into the first 48 bits', () => {
    const gen = createUuid7({ randomSource: seededSource(7), now: () => FIXED_MS });
    expect(decodedTsMs(gen())).toBe(FIXED_MS);
  });

  it('is strictly monotonic inside one millisecond (counter, not randomness)', () => {
    const gen = createUuid7({ randomSource: constantSource, now: () => FIXED_MS });
    let prev = gen();
    for (let i = 0; i < 1000; i += 1) {
      const next = gen();
      expect(next > prev).toBe(true);
      prev = next;
    }
  });

  it('never goes back on clock rollback', () => {
    const times = [FIXED_MS, FIXED_MS - 5000, FIXED_MS - 9000, FIXED_MS - 9000];
    let idx = 0;
    const gen = createUuid7({
      randomSource: seededSource(11),
      now: () => times[Math.min(idx++, times.length - 1)],
    });
    let prev = gen();
    for (let i = 0; i < 20; i += 1) {
      const next = gen();
      expect(next > prev).toBe(true);
      expect(decodedTsMs(next)).toBeGreaterThanOrEqual(FIXED_MS);
      prev = next;
    }
  });

  it('produces 10k unique ids from the real CSPRNG source', () => {
    const gen = createUuid7({ randomSource: resolveCsprngSource() });
    const seen = new Set<string>();
    for (let i = 0; i < 10_000; i += 1) {
      seen.add(gen());
    }
    expect(seen.size).toBe(10_000);
  });

  it('never calls Math.random', () => {
    const spy = vi.spyOn(Math, 'random').mockImplementation(() => {
      throw new Error('Math.random must not be used');
    });
    try {
      const gen = createUuid7({ randomSource: resolveCsprngSource(), now: () => FIXED_MS });
      expect(gen()).toMatch(UUID7_RE);
    } finally {
      spy.mockRestore();
    }
  });

  it('is deterministic for identical source and clock', () => {
    const a = createUuid7({ randomSource: seededSource(42), now: () => FIXED_MS });
    const b = createUuid7({ randomSource: seededSource(42), now: () => FIXED_MS });
    const seqA: string[] = [];
    const seqB: string[] = [];
    for (let i = 0; i < 50; i += 1) {
      seqA.push(a());
      seqB.push(b());
    }
    expect(seqB).toEqual(seqA);
  });
});

describe('resolveCsprngSource / defaultUuid7 fail-closed (ADR-030 D4.1/F3)', () => {
  it('throws UserDataError(INVALID_INPUT) without crypto.getRandomValues', () => {
    vi.stubGlobal('crypto', undefined);
    try {
      expect(() => resolveCsprngSource()).toThrowError(UserDataError);
      try {
        resolveCsprngSource();
        throw new Error('expected resolveCsprngSource to throw');
      } catch (e) {
        expect(e).toBeInstanceOf(UserDataError);
        expect((e as UserDataError).code).toBe('INVALID_INPUT');
      }
      expect(() => defaultUuid7()).toThrowError(UserDataError);
      try {
        defaultUuid7();
        throw new Error('expected defaultUuid7 to throw');
      } catch (e) {
        expect(e).toBeInstanceOf(UserDataError);
        expect((e as UserDataError).code).toBe('INVALID_INPUT');
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});