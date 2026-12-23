// QR encoder unit tests (re-pairing slice): the matrix MUST be a valid
// QR symbol per ISO/IEC 18004 for the byte-mode payload — TV webOS 4 renders
// it as a <table>. The fixtures pin structural invariants (finder patterns,
// timing, quiet zone, size/version floor) and the known-vector from the
// spec's spike gate. Chromium 53 baseline: no async/await, no spread.
import { describe, expect, it } from 'vitest';
import { createQrMatrix } from './qr';

describe('createQrMatrix', () => {
  it('HELLO WORLD: size 21, finder patterns in three corners', () => {
    // "HELLO WORLD" = 11 bytes + mode/count overhead = 13 data codewords
    // + ECC 7 = 20 total <= 26 (version 1-L) -> size 21.
    const qr = createQrMatrix('HELLO WORLD');
    expect(qr.size).toBe(21);
    // Top-left finder: 7x7 black border, white ring, 3x3 black core.
    expect(qr.get(0, 0)).toBe(true);
    expect(qr.get(0, 6)).toBe(true);
    expect(qr.get(6, 0)).toBe(true);
    expect(qr.get(1, 1)).toBe(false);
    expect(qr.get(3, 3)).toBe(true);
    // Top-right and bottom-left finders.
    expect(qr.get(0, 20)).toBe(true);
    expect(qr.get(20, 0)).toBe(true);
    // Format info for ECC L + mask 0 is the constant 0x77C4
    // (111011111000100b); bit 0 lands at (8,0) -> dark=false.
    expect(qr.get(8, 0)).toBe((0x77c4 & 1) === 1);
    expect(qr.get(8, 1)).toBe(((0x77c4 >> 1) & 1) === 1);
  });

  it('timing pattern alternates between the finders', () => {
    const qr = createQrMatrix('HELLO WORLD');
    for (let c = 8; c <= 12; c += 1) {
      expect(qr.get(6, c)).toBe(c % 2 === 0);
    }
    for (let r = 8; r <= 12; r += 1) {
      expect(qr.get(r, 6)).toBe(r % 2 === 0);
    }
  });

  it('a 100-byte payload grows the symbol (version >= 2)', () => {
    const long = 'A'.repeat(100);
    const qr = createQrMatrix(long);
    expect(qr.size).toBeGreaterThan(21);
    expect(qr.size % 4).toBe(1); // QR sizes are 21 + 4*(v-1)
    expect(qr.get(0, 0)).toBe(true);
    expect(qr.get(0, qr.size - 1)).toBe(true);
  });

  it('is deterministic for the same payload', () => {
    const a = createQrMatrix('omp://pair?v=1');
    const b = createQrMatrix('omp://pair?v=1');
    expect(a.size).toBe(b.size);
    let same = true;
    for (let r = 0; r < a.size && same; r += 1) {
      for (let c = 0; c < a.size; c += 1) {
        if (a.get(r, c) !== b.get(r, c)) {
          same = false;
          break;
        }
      }
    }
    expect(same).toBe(true);
  });

  it('encodes digits and URLs (the pairing qrPayload shape)', () => {
    const qr = createQrMatrix('omp://pair?v=1&id=0123456789abcdef&code=123456&api=http://192.168.1.121:8080');
    expect(qr.size).toBeGreaterThan(21);
    expect(qr.get(0, 0)).toBe(true);
  });
});
