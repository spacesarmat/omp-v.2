// UUIDv7 generator tests (ADR-030 D4.1/F3, phase 1 Task 1).
import { describe, expect, it, vi } from 'vitest';
import { UserDataError } from './errors.js';
import {
  createUuid4,
  createUuid7,
  defaultUuid7,
  resolveCsprngSource,
} from './uuid.js';
import type { UuidRandomSource } from './uuid.js';

const UUID7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const UUID4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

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

  // Greptile P1 (PR #55): the drawn random bytes MUST seed the counter, so
  // two generators over DIFFERENT sources never emit the same id in the
  // same millisecond (the old code discarded `rand` and reset to 0n).
  it('two generators with different CSPRNG sources never collide in one millisecond', () => {
    const srcA: UuidRandomSource = (dest) => dest.fill(0x11);
    const srcB: UuidRandomSource = (dest) => dest.fill(0x22);
    const a = createUuid7({ randomSource: srcA, now: () => FIXED_MS });
    const b = createUuid7({ randomSource: srcB, now: () => FIXED_MS });
    const idsA = new Set<string>();
    const idsB = new Set<string>();
    for (let i = 0; i < 100; i += 1) {
      idsA.add(a());
      idsB.add(b());
    }
    expect(idsA.size).toBe(100);
    for (const id of idsB) {
      expect(idsA.has(id)).toBe(false);
    }
  });

  it('seeds the counter from the drawn bytes (rand bits reflect the source)', () => {
    // 0x5a-filled source (10 bytes): rebuild the expected 74-bit counter
    // from the same bytes and compare the encoded rand_a/rand_b bits.
    const gen = createUuid7({ randomSource: constantSource, now: () => FIXED_MS });
    const hex = gen().replace(/-/g, '');
    const randA = BigInt(parseInt(hex.slice(12, 16), 16) & 0x0fff);
    const randB = BigInt('0x' + hex.slice(16)) & ((1n << 62n) - 1n);
    const drawn = new Uint8Array(10).fill(0x5a);
    let seeded = 0n;
    for (let i = 0; i < drawn.length; i += 1) {
      seeded = (seeded << 8n) | BigInt(drawn[i]!);
    }
    seeded &= (1n << 74n) - 1n;
    expect(randA).toBe(seeded >> 62n);
    expect(randB).toBe(seeded & ((1n << 62n) - 1n));
  });

  // Greptile P1 (PR #55): generator state (lastMs/counter) is committed only
  // AFTER randomSource succeeds - a throwing source must not leave a
  // half-committed state (e.g. lastMs advanced with an unseeded counter).
  it('a throwing randomSource leaves generator state untouched (fail-closed)', () => {
    let calls = 0;
    const failing: UuidRandomSource = (dest) => {
      calls += 1;
      if (calls === 1) {
        throw new Error('csprng unavailable');
      }
      dest.fill(0x33);
    };
    const gen = createUuid7({ randomSource: failing, now: () => FIXED_MS });
    expect(() => gen()).toThrow('csprng unavailable');
    // State was NOT committed: the retry reseeds from scratch (source called
    // again) instead of incrementing a counter that was never seeded.
    const id = gen();
    expect(id).toMatch(UUID7_RE);
    expect(calls).toBe(2);
    expect(decodedTsMs(id)).toBe(FIXED_MS);
  });

  // Counter overflow branch: a 0xff-filled source seeds the 74-bit counter
  // with 2^74 - 1 (seedLimbs discards the top 6 bits of dest[0]; 0xff & 0x03
  // = 0x03 keeps bits 72..73 set), so the very next same-ms call finds both
  // limbs at their maximum. It must NOT throw: the millisecond advances by 1
  // and the counter reseeds from freshly drawn bytes.
  it('advances the millisecond and reseeds when the 74-bit counter overflows', () => {
    let draws = 0;
    // First draw 0xff (all-ones counter); later draws 0x5a so the reseeded
    // counter is distinguishable and no longer at its maximum.
    const source: UuidRandomSource = (dest) => {
      draws += 1;
      dest.fill(draws === 1 ? 0xff : 0x5a);
    };
    const gen = createUuid7({ randomSource: source, now: () => FIXED_MS });

    const first = gen(); // seeds the counter with all 74 bits set
    expect(first).toMatch(UUID7_RE);
    expect(decodedTsMs(first)).toBe(FIXED_MS);

    const overflowed = gen(); // both limbs at max -> overflow branch (no throw)
    expect(overflowed).toMatch(UUID7_RE);
    expect(overflowed[14]).toBe('7'); // version nibble preserved
    expect(decodedTsMs(overflowed)).toBe(FIXED_MS + 1);
    expect(overflowed > first).toBe(true);

    // Reseeded counter is below the maximum: the next same-ms call takes the
    // normal increment path (no reseed, no throw, still monotonic).
    const after = gen();
    expect(after).toMatch(UUID7_RE);
    expect(decodedTsMs(after)).toBe(FIXED_MS + 1);
    expect(after > overflowed).toBe(true);
    expect(draws).toBe(2); // only the overflow call reseeded
  });
});

// UUIDv4 generator (ADR-030 Q4): outbox operation ids stay v4; fully random
// bytes with version nibble 4 and variant 10xx. CSPRNG-injected, BigInt-free.
describe('createUuid4', () => {
  it('emits RFC 4122 UUIDv4 shape (version 4, variant 10xx)', () => {
    const gen = createUuid4({ randomSource: seededSource(7) });
    for (let i = 0; i < 100; i += 1) {
      expect(gen()).toMatch(UUID4_RE);
    }
  });

  it('sets the version nibble to 4 and the variant nibble to 10xx', () => {
    const gen = createUuid4({ randomSource: seededSource(9) });
    for (let i = 0; i < 50; i += 1) {
      const id = gen();
      expect(id.charAt(14)).toBe('4'); // version nibble (dashed string)
      const variant = parseInt(id.charAt(19), 16); // variant nibble: 8..b
      expect(variant >= 8 && variant <= 11).toBe(true);
    }
  });

  it('produces 1000 unique ids from the real CSPRNG source', () => {
    const gen = createUuid4({ randomSource: resolveCsprngSource() });
    const seen = new Set<string>();
    for (let i = 0; i < 1000; i += 1) {
      seen.add(gen());
    }
    expect(seen.size).toBe(1000);
  });

  it('a throwing randomSource propagates (fail-closed, stateless)', () => {
    const failing: UuidRandomSource = () => {
      throw new Error('csprng unavailable');
    };
    const gen = createUuid4({ randomSource: failing });
    expect(() => gen()).toThrow('csprng unavailable');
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