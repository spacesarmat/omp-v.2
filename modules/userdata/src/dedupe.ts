/**
 * Duplicate-check primitives (plan 2, task 2.6).
 *
 * Spec: docs/knowledge/06-Backend/User Data and Sync.md («Дубликаты торрентов»).
 * The canonical torrent key is the infohash in lowercase hex (btih). Magnets
 * may carry base32 infohashes (RFC 4648, 32 chars = 160 bits), so both forms
 * are accepted and normalized. Validation errors are INVALID_INPUT; callers
 * (the sync engine, rule 8) drop invalid infohashes from pulled records.
 */

import { UserDataError } from './errors.js';

/** RFC 4648 base32 alphabet (no padding). */
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

const HEX_40 = /^[0-9a-f]{40}$/i;
const BASE32_32 = /^[A-Z2-7]{32}$/i;

/**
 * Normalizes an infohash to the canonical lowercase 40-char hex form.
 * Accepts 40-char hex or 32-char base32 (magnet form); trims whitespace.
 * Throws INVALID_INPUT on anything else.
 */
export function normalizeInfohash(raw: string): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (HEX_40.test(value)) {
    return value.toLowerCase();
  }
  if (BASE32_32.test(value)) {
    const decoded = decodeBase32(value.toUpperCase());
    if (decoded !== null) {
      return decoded;
    }
  }
  throw new UserDataError(
    'INVALID_INPUT',
    'invalid infohash: expected 40 hex characters or 32 base32 characters',
  );
}

/** Decodes 32 base32 chars to 40 hex chars, or null on invalid input. */
function decodeBase32(value: string): string | null {
  let bits = 0;
  let acc = 0;
  let out = '';
  for (const ch of value) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx < 0) {
      return null;
    }
    acc = (acc << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out += ((acc >>> bits) & 0xff).toString(16).padStart(2, '0');
    }
  }
  // Leftover bits must be zero padding.
  if (bits > 0 && (acc & ((1 << bits) - 1)) !== 0) {
    return null;
  }
  return out;
}

/**
 * Validates a file index: must be an integer >= 0 when provided
 * (undefined means "not provided" and passes).
 */
export function assertValidFileIndex(fileIndex: number | undefined): void {
  if (fileIndex === undefined) {
    return;
  }
  if (!Number.isInteger(fileIndex) || fileIndex < 0) {
    throw new UserDataError(
      'INVALID_INPUT',
      'fileIndex must be an integer >= 0',
    );
  }
}

/** Validates a size in bytes: must be an integer >= 0 (spec: sizeBytes >= 0). */
export function assertValidSizeBytes(sizeBytes: number): void {
  if (!Number.isInteger(sizeBytes) || sizeBytes < 0) {
    throw new UserDataError(
      'INVALID_INPUT',
      'sizeBytes must be an integer >= 0',
    );
  }
}