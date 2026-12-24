// UUIDv7 generator (RFC 9562) for entity ids — ADR-030 D4.1/F3, phase 1 Task 1.
//
// Layout (16 bytes, big-endian): bytes[0..5] unix_ts_ms (48 bit);
// bytes[6] = 0x70 | rand_a high nibble; bytes[7] = rand_a low byte (rand_a = 12 bit);
// bytes[8] = 0x80 | rand_b top 6 bits; bytes[9..15] = rand_b low 56 bits (rand_b = 62 bit).
// Monotonicity inside one millisecond comes from a 74-bit counter over rand_a||rand_b;
// on a fresh millisecond (and on counter overflow, where the millisecond advances)
// the counter is SEEDED from freshly drawn CSPRNG bytes, so ids generated in the same
// millisecond by different generators (or across restarts) never collide. Generator
// state (lastMs/counter) is committed only AFTER randomSource succeeds: a throwing
// source leaves the previous state intact (fail-closed, no partial mutation).
// The CSPRNG is injectable and fail-closed: without crypto.getRandomValues nothing is
// generated (no Math.random fallback) — ADR-030 D4.1/F3.
// The 74-bit counter is carried as two exact Number limbs (high = bits 73..53,
// low = bits 52..0): no big-integer types, per ADR-030 slice 2 (Chromium 53
// bundle constraint).
import { UserDataError } from './errors.js';

/** Fills `dest` with cryptographically secure random bytes (CSPRNG). */
export type UuidRandomSource = (dest: Uint8Array) => void;

export interface CreateUuid7Options {
  /** CSPRNG source; required; fail-closed when absent (ADR-030 D4.1/F3). */
  randomSource: UuidRandomSource;
  /** Clock in milliseconds; injected for deterministic tests; default Date.now. */
  now?: () => number;
}

// The 74-bit counter split into two exact Number limbs: low holds bits 0..52
// (0 .. 2^53 - 1), high holds bits 53..73 (0 .. 2^21 - 1).
const MAX_COUNTER_LOW = 0x1fffffffffffff; // 2^53 - 1
const MAX_COUNTER_HIGH = 0x1fffff; // 2^21 - 1

/**
 * Splits the drawn `rand` bytes (10 bytes, big-endian) into the two counter
 * limbs: low = bits 0..52, high = bits 53..73 of the 74-bit counter (the top
 * 6 bits of rand[0] are discarded). Shifts of 32 or more wrap modulo 32 in
 * JS, so bytes at bit offsets >= 32 are placed by exact multiplication;
 * every term and the total stay below 2^53, so the arithmetic is exact.
 */
function seedLimbs(rand: Uint8Array): { high: number; low: number } {
  const byte = (i: number): number => rand[i]!; // rand is always a 10-byte buffer
  const low =
    byte(9) +
    byte(8) * 2 ** 8 +
    byte(7) * 2 ** 16 +
    byte(6) * 2 ** 24 +
    byte(5) * 2 ** 32 +
    byte(4) * 2 ** 40 +
    (byte(3) & 0x1f) * 2 ** 48;
  const high =
    (byte(3) >>> 5) | ((byte(2) & 0xff) << 3) | ((byte(1) & 0xff) << 11) | ((byte(0) & 0x03) << 19);
  return { high, low };
}

function toUuidHex(bytes: Uint8Array): string {
  let hex = '';
  for (const b of bytes) {
    hex += (b >> 4).toString(16) + (b & 0x0f).toString(16);
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** UUIDv7 (RFC 9562), monotonic inside one millisecond; see file header for layout. */
export function createUuid7(options: CreateUuid7Options): () => string {
  const { randomSource } = options;
  const now = options.now ?? (() => Date.now());
  const bytes = new Uint8Array(16);
  const rand = new Uint8Array(10);
  let lastMs = -1;
  let counterHigh = 0;
  let counterLow = 0;

  return () => {
    const currentMs = Math.max(now(), lastMs);
    // Compute the next state into locals; commit only after every fallible
    // step (randomSource) succeeded - a throwing source must not corrupt
    // lastMs/counter (Greptile P1, PR #55).
    let ms = currentMs;
    let nextHigh: number;
    let nextLow: number;
    if (currentMs !== lastMs) {
      // Fresh millisecond: seed the counter from CSPRNG bytes so ids drawn
      // here differ from ids drawn by any other generator in the same ms.
      randomSource(rand);
      const seeded = seedLimbs(rand);
      nextHigh = seeded.high;
      nextLow = seeded.low;
    } else if (counterHigh === MAX_COUNTER_HIGH && counterLow === MAX_COUNTER_LOW) {
      // Counter overflow (all 74 bits set): advance the millisecond and reseed.
      ms = currentMs + 1;
      randomSource(rand);
      const seeded = seedLimbs(rand);
      nextHigh = seeded.high;
      nextLow = seeded.low;
    } else if (counterLow === MAX_COUNTER_LOW) {
      // Low limb at its maximum: wrap it and carry into the high limb.
      nextHigh = counterHigh + 1;
      nextLow = 0;
    } else {
      nextHigh = counterHigh;
      nextLow = counterLow + 1;
    }
    lastMs = ms;
    counterHigh = nextHigh;
    counterLow = nextLow;

    let v = ms;
    for (let i = 5; i >= 0; i -= 1) {
      bytes[i] = v % 256;
      v = Math.floor(v / 256);
    }
    // Counter -> bytes[6..15], big-endian: high = bits 73..53, low = bits 52..0.
    // Shifts of 32 or more wrap modulo 32 in JS, so the low bytes at bit
    // offsets 48/40/32 are extracted by exact division instead of >>>.
    bytes[6] = 0x70 | ((counterHigh >>> 17) & 0x0f);
    bytes[7] = (counterHigh >>> 9) & 0xff;
    bytes[8] = 0x80 | ((counterHigh >>> 3) & 0x3f);
    bytes[9] = ((counterHigh & 0x07) << 5) | Math.floor(counterLow / 2 ** 48);
    bytes[10] = Math.floor(counterLow / 2 ** 40) & 0xff;
    bytes[11] = Math.floor(counterLow / 2 ** 32) & 0xff;
    bytes[12] = (counterLow >>> 24) & 0xff;
    bytes[13] = (counterLow >>> 16) & 0xff;
    bytes[14] = (counterLow >>> 8) & 0xff;
    bytes[15] = counterLow & 0xff;
    return toUuidHex(bytes);
  };
}

export interface CreateUuid4Options {
  /** CSPRNG source; required; fail-closed when absent (ADR-030 D4.1/F3). */
  randomSource: UuidRandomSource;
}

/** UUIDv4 (RFC 4122): fully random bytes, version nibble 4, variant 10xx.
 *  Outbox operation ids stay v4 per ADR-030 Q4 (sortability not needed);
 *  feed an injected CSPRNG for Chromium-53-safe generation (no
 *  crypto.randomUUID). Big-integer-free like createUuid7 (Chromium-53-safe). */
export function createUuid4(options: CreateUuid4Options): () => string {
  const { randomSource } = options;
  const bytes = new Uint8Array(16);
  return () => {
    randomSource(bytes);
    bytes[6] = (bytes[6]! & 0x0f) | 0x40; // version 4
    bytes[8] = (bytes[8]! & 0x3f) | 0x80; // variant RFC 4122
    return toUuidHex(bytes);
  };
}

/** Default CSPRNG source over crypto.getRandomValues (secure context).
 * Fail-closed: no getRandomValues -> UserDataError('INVALID_INPUT'); never Math.random.
 * Chromium 53 baseline: the bare `crypto` global is window-scope and available
 * there; `globalThis` is NOT (Chrome 71+) — reading `globalThis.crypto` throws
 * a ReferenceError on the real webOS 4.0 TV instead of the fail-closed error
 * (live finding 2026-12-24), so the lookup goes through the bare global with
 * a typeof guard. */
export function resolveCsprngSource(): UuidRandomSource {
  const cryptoImpl =
    typeof crypto !== 'undefined' &&
    typeof crypto.getRandomValues === 'function'
      ? crypto
      : undefined;
  if (!cryptoImpl || typeof cryptoImpl.getRandomValues !== 'function') {
    throw new UserDataError(
      'INVALID_INPUT',
      'crypto.getRandomValues is unavailable; UUIDv7 generation requires a CSPRNG (ADR-030 D4.1/F3)',
    );
  }
  return (dest: Uint8Array) => {
    cryptoImpl.getRandomValues(dest);
  };
}

let cachedDefault: (() => string) | undefined;

/** Lazy memoized default v7 generator; throws on first call without a CSPRNG. */
export function defaultUuid7(): () => string {
  if (cachedDefault === undefined) {
    cachedDefault = createUuid7({ randomSource: resolveCsprngSource() });
  }
  return cachedDefault;
}