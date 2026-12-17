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
import { UserDataError } from './errors.js';

/** Fills `dest` with cryptographically secure random bytes (CSPRNG). */
export type UuidRandomSource = (dest: Uint8Array) => void;

export interface CreateUuid7Options {
  /** CSPRNG source; required; fail-closed when absent (ADR-030 D4.1/F3). */
  randomSource: UuidRandomSource;
  /** Clock in milliseconds; injected for deterministic tests; default Date.now. */
  now?: () => number;
}

const COUNTER_BITS = 74n;
const COUNTER_MAX = 1n << COUNTER_BITS;
const COUNTER_MASK = COUNTER_MAX - 1n;
const RAND_B_MASK = (1n << 62n) - 1n;

/** Reads `rand` (10 bytes, big-endian) as a counter value inside the 74-bit range. */
function readCounter(rand: Uint8Array): bigint {
  let v = 0n;
  for (let i = 0; i < rand.length; i += 1) {
    v = (v << 8n) | BigInt(rand[i]!);
  }
  return v & COUNTER_MASK;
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
  let counter = 0n;

  return () => {
    const currentMs = Math.max(now(), lastMs);
    // Compute the next state into locals; commit only after every fallible
    // step (randomSource) succeeded - a throwing source must not corrupt
    // lastMs/counter (Greptile P1, PR #55).
    let ms = currentMs;
    let nextCounter: bigint;
    if (currentMs !== lastMs) {
      // Fresh millisecond: seed the counter from CSPRNG bytes so ids drawn
      // here differ from ids drawn by any other generator in the same ms.
      randomSource(rand);
      nextCounter = readCounter(rand);
    } else if (counter + 1n >= COUNTER_MAX) {
      // Counter overflow: advance the millisecond and reseed.
      ms = currentMs + 1;
      randomSource(rand);
      nextCounter = readCounter(rand);
    } else {
      nextCounter = counter + 1n;
    }
    lastMs = ms;
    counter = nextCounter;

    let v = ms;
    for (let i = 5; i >= 0; i -= 1) {
      bytes[i] = v % 256;
      v = Math.floor(v / 256);
    }
    const randA = counter >> 62n;
    const randB = counter & RAND_B_MASK;
    bytes[6] = 0x70 | Number((randA >> 8n) & 0x0fn);
    bytes[7] = Number(randA & 0xffn);
    bytes[8] = 0x80 | Number((randB >> 56n) & 0x3fn);
    for (let i = 1; i < 8; i += 1) {
      bytes[8 + i] = Number((randB >> BigInt(56 - 8 * i)) & 0xffn);
    }
    return toUuidHex(bytes);
  };
}

/** Default CSPRNG source over crypto.getRandomValues (secure context).
 * Fail-closed: no getRandomValues -> UserDataError('INVALID_INPUT'); never Math.random. */
export function resolveCsprngSource(): UuidRandomSource {
  const cryptoImpl = globalThis.crypto;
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