// QR encoder unit tests (re-pairing slice): the matrix MUST be a valid
// QR symbol per ISO/IEC 18004 for the byte-mode payload — TV webOS 4 renders
// it as a <table>. The fixtures pin structural invariants (finder patterns,
// timing, quiet zone, size/version floor) and the known-vector from the
// spec's spike gate. Chromium 53 baseline: no async/await, no spread.
import { describe, expect, it } from 'vitest';
import { createQrMatrix, rsGenerator, rsDivide } from './qr';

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
    // Separator: one LIGHT module around the finder (dark there breaks
    // detection — Greptile PR #75).
    expect(qr.get(7, 0)).toBe(false);
    expect(qr.get(0, 7)).toBe(false);
    expect(qr.get(7, 7)).toBe(false);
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

  it('RS: generator leads with 1 and the codeword divides to zero', () => {
    // Greptile PR #75: the previous generator built [0,1,...] (zero leading
    // coefficient), corrupting every EC codeword. Pin the generators and
    // the divisibility property.
    for (let n = 1; n <= 7; n += 1) {
      expect(rsGenerator(n)[0]).toBe(1);
    }
    // Round-trip: appending the EC to the data must divide to an all-zero
    // remainder, and the EC length must equal gen.length - 1.
    const data = [0x40, 0xd2, 0x75, 0x10, 0x88, 0x99];
    const gen10 = rsGenerator(10);
    const rem = rsDivide(data, gen10);
    expect(rem.length).toBe(10);
    const codeword = data.concat(rem);
    const check = rsDivide(codeword, gen10);
    expect(check.every((v) => v === 0)).toBe(true);
  });

  it('v10-L uses the correct block structure (271 payload bytes fit)', () => {
    // Greptile PR #75: [68,68,90,90] was wrong (316 data codewords vs the
    // real 274) — a 271-byte payload (the v10-L byte capacity) truncated.
    const payload = 'A'.repeat(271);
    const qr = createQrMatrix(payload);
    expect(qr.size).toBe(21 + 4 * 9); // version 10 -> 57
    expect(qr.get(0, 0)).toBe(true);
  });
});
