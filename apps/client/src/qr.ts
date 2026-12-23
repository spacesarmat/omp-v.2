// Minimal QR encoder (re-pairing slice): byte mode, ECC level L, versions
// 1-10, fixed mask 0 — enough to render the backend's qrPayload (an
// omp://pair URL, ~100-120 bytes) as a scannable matrix on the TV screen.
// Chromium 53 baseline: no async/await, no spread, no optional chaining.
// Reference: ISO/IEC 18004 (the encoding pipeline is documented inline at
// each step). Round-2 review fixes (Greptile PR #75): correct RS generator
// (leading coefficient must be 1), correct v10-L block structure
// [68,68,69,69], explicit two-copy format info placement, finder separator
// kept light, dead placeholder packing removed.
const EC_L = 0x01; // format-info ECC bits for level L

// Versions 1-10, ECC L: [totalCodewords, ecPerBlock, [dataPerBlock...]]
// (ISO/IEC 18004 table: level L). Byte capacity = sum(data) - headers.
// v10-L is 2x68 + 2x69 data (271 bytes), NOT 2x68 + 2x90 — the wrong
// lengths truncated long payloads (Greptile PR #75).
const VERSION_TABLE: Array<{ total: number; ec: number; blocks: number[] }> = [
  { total: 26, ec: 7, blocks: [19] },
  { total: 44, ec: 10, blocks: [34] },
  { total: 70, ec: 15, blocks: [55] },
  { total: 100, ec: 20, blocks: [80] },
  { total: 134, ec: 26, blocks: [108] },
  { total: 172, ec: 18, blocks: [68, 68] },
  { total: 196, ec: 20, blocks: [78, 78] },
  { total: 242, ec: 24, blocks: [97, 97] },
  { total: 282, ec: 30, blocks: [116, 116] },
  { total: 346, ec: 18, blocks: [68, 68, 69, 69] },
];

// GF(256) arithmetic with the QR primitive polynomial 0x11d.
const GF_EXP: number[] = [0];
const GF_LOG: number[] = [0];
(function buildGf(): void {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x = x << 1;
    if (x >= 256) {
      x = x ^ 0x11d;
    }
  }
  for (let i = 255; i < 512; i += 1) {
    const mirror = GF_EXP[i - 255];
    if (mirror !== undefined) {
      GF_EXP[i] = mirror;
    }
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) {
    return 0;
  }
  const logA = GF_LOG[a];
  const logB = GF_LOG[b];
  if (logA === undefined || logB === undefined) {
    return 0;
  }
  const sum = logA + logB;
  const exp = GF_EXP[sum];
  return exp === undefined ? 0 : exp;
}

/** Generator polynomial of degree n over GF(256): the product (x + a^i),
 *  built by multiplying the current poly by (x + a^i) each step. The
 *  leading coefficient MUST stay 1 — the previous push-based build left a
 *  zero leading coefficient and corrupted every EC codeword (Greptile
 *  PR #75). */
/** Exported for the divisibility fixture (mirrors findBigIntViolations). */
export function rsGenerator(n: number): number[] {
  let poly: number[] = [1];
  for (let i = 0; i < n; i += 1) {
    const ai = GF_EXP[i] === undefined ? 0 : (GF_EXP[i] as number);
    const next: number[] = [];
    for (let j = 0; j <= poly.length; j += 1) {
      // next[j] = poly[j] (x term) + a^i * poly[j-1] (constant shift).
      const xTerm = j < poly.length ? poly[j] : 0;
      const shifted = j > 0 ? poly[j - 1] : 0;
      const prev = shifted === undefined ? 0 : shifted;
      if (xTerm === undefined) {
        continue;
      }
      next.push(xTerm ^ gfMul(prev, ai));
    }
    poly = next;
  }
  return poly;
}

/** Synthetic division: remainder of `chunk` (MSB-first codewords) divided
 *  by `gen`. `chunk` is extended with gen.length-1 zero positions, and the
 *  remainder (the last gen.length-1 positions) is returned — appending it
 *  to the chunk makes the polynomial divisible by gen (the round-trip
 *  fixture pins this). The noUncheckedIndexedAccess guards CANNOT skip the
 *  EC region: it is pre-allocated with zeros, and the loop bound covers
 *  only the data positions (the zero-padded tail was missing in the first
 *  rewrite — every QR shipped without EC bytes; Greptile PR #75). */
export function rsDivide(chunk: number[], gen: number[]): number[] {
  const rem = chunk.slice();
  for (let i = 0; i < gen.length - 1; i += 1) {
    rem.push(0);
  }
  const dataLen = chunk.length;
  for (let i = 0; i < dataLen; i += 1) {
    const factor = rem[i];
    if (factor === undefined || factor === 0) {
      continue;
    }
    for (let j = 0; j < gen.length; j += 1) {
      const gj = gen[j];
      const cur = rem[i + j];
      if (gj === undefined || cur === undefined) {
        continue;
      }
      rem[i + j] = cur ^ gfMul(gj, factor);
    }
  }
  return rem.slice(dataLen);
}

function versionEntry(version: number): {
  total: number;
  ec: number;
  blocks: number[];
} {
  const v = VERSION_TABLE[version - 1];
  if (v === undefined) {
    throw new Error('qr: unsupported version ' + version);
  }
  return v;
}

function byteCapacity(version: number): number {
  const v = versionEntry(version);
  let data = 0;
  for (let i = 0; i < v.blocks.length; i += 1) {
    const b = v.blocks[i];
    if (b !== undefined) {
      data += b;
    }
  }
  // mode(4) + count(8 for v1-9, 16 for v10) occupy bits before the bytes.
  const countBits = version >= 10 ? 16 : 8;
  return Math.floor((data * 8 - 4 - countBits) / 8);
}

function pickVersion(byteLength: number): number {
  for (let v = 1; v <= 10; v += 1) {
    if (byteLength <= byteCapacity(v)) {
      return v;
    }
  }
  throw new Error('qr: payload too large (max ' + byteCapacity(10) + ' bytes)');
}

/** Bit stream builder (MSB first, ISO 18004 §8.7). */
class BitBuffer {
  private bits: boolean[] = [];
  pushBit(bit: boolean): void {
    this.bits.push(bit);
  }
  pushByte(value: number): void {
    for (let i = 7; i >= 0; i -= 1) {
      this.bits.push(((value >> i) & 1) === 1);
    }
  }
  pushInt(value: number, count: number): void {
    for (let i = count - 1; i >= 0; i -= 1) {
      this.bits.push(((value >> i) & 1) === 1);
    }
  }
  length(): number {
    return this.bits.length;
  }
  bitAt(i: number): boolean {
    const b = this.bits[i];
    return b === undefined ? false : b;
  }
}

/** Alignment pattern centers for versions 2-10 (ISO 18004 annex). */
const ALIGN_CENTERS: Record<number, number[]> = {
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
};

export interface QrMatrix {
  size: number;
  get(r: number, c: number): boolean;
}

export function createQrMatrix(payload: string, opts?: { ecc?: 'L' }): QrMatrix {
  if (opts !== undefined && opts.ecc !== 'L') {
    throw new Error('qr: only ECC level L is supported');
  }
  const bytes: number[] = [];
  for (let i = 0; i < payload.length; i += 1) {
    bytes.push(payload.charCodeAt(i) & 0xff);
  }
  const version = pickVersion(bytes.length);
  const v = versionEntry(version);

  // --- 1. Data bit stream: mode(0100) + count + bytes + terminator + pads.
  const stream = new BitBuffer();
  stream.pushInt(0b0100, 4);
  stream.pushInt(bytes.length, version >= 10 ? 16 : 8);
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i];
    if (b !== undefined) {
      stream.pushByte(b);
    }
  }
  let totalData = 0;
  for (let i = 0; i < v.blocks.length; i += 1) {
    const b = v.blocks[i];
    if (b !== undefined) {
      totalData += b;
    }
  }
  const terminator = totalData * 8 - stream.length();
  for (let i = 0; i < terminator && i < 4; i += 1) {
    stream.pushBit(false);
  }
  while (stream.length() % 8 !== 0) {
    stream.pushBit(false);
  }
  const padBytes = [0xec, 0x11];
  let padIndex = 0;
  while (stream.length() < totalData * 8) {
    const pad = padBytes[padIndex % 2];
    if (pad !== undefined) {
      stream.pushByte(pad);
    }
    padIndex += 1;
  }

  // --- 2. Pack codewords, ECC per block + interleave (ISO 18004 §8.5).
  const dataBlocks: number[][] = [];
  let offset = 0;
  for (let i = 0; i < v.blocks.length; i += 1) {
    const b = v.blocks[i];
    if (b === undefined) {
      continue;
    }
    const packed: number[] = [];
    for (let j = 0; j < b; j += 1) {
      let cw = 0;
      for (let k = 0; k < 8; k += 1) {
        cw = (cw << 1) | (stream.bitAt(offset * 8 + j * 8 + k) ? 1 : 0);
      }
      packed.push(cw);
    }
    dataBlocks.push(packed);
    offset += b;
  }
  const ecBlocks: number[][] = [];
  const gen = rsGenerator(v.ec);
  for (let i = 0; i < dataBlocks.length; i += 1) {
    const block = dataBlocks[i];
    if (block !== undefined) {
      ecBlocks.push(rsDivide(block, gen));
    }
  }
  const final: number[] = [];
  const maxData = Math.max.apply(
    null,
    dataBlocks.map((b) => b.length),
  );
  for (let i = 0; i < maxData; i += 1) {
    for (let b = 0; b < dataBlocks.length; b += 1) {
      const block = dataBlocks[b];
      const cw = block === undefined ? undefined : block[i];
      if (cw !== undefined) {
        final.push(cw);
      }
    }
  }
  for (let i = 0; i < v.ec; i += 1) {
    for (let b = 0; b < ecBlocks.length; b += 1) {
      const block = ecBlocks[b];
      const cw = block === undefined ? undefined : block[i];
      if (cw !== undefined) {
        final.push(cw);
      }
    }
  }

  // --- 3. Module matrix: function patterns + data + mask 0 (ISO §8.8).
  const size = 21 + (version - 1) * 4;
  const modules: Array<Array<boolean | undefined>> = [];
  const reserved: boolean[][] = [];
  for (let r = 0; r < size; r += 1) {
    const row: Array<boolean | undefined> = [];
    const resRow: boolean[] = [];
    for (let c = 0; c < size; c += 1) {
      row.push(undefined);
      resRow.push(false);
    }
    modules.push(row);
    reserved.push(resRow);
  }

  function setModule(r: number, c: number, dark: boolean): void {
    const row = modules[r];
    if (row !== undefined) {
      row[c] = dark;
    }
  }
  function markReserved(r: number, c: number): void {
    const row = reserved[r];
    if (row !== undefined) {
      row[c] = true;
    }
  }
  function placeFinder(r0: number, c0: number): void {
    // Dark ring + core strictly INSIDE the 7x7 finder; the surrounding
    // one-module separator is reserved LIGHT (painting it dark breaks
    // detection — Greptile PR #75).
    for (let r = 0; r < 7; r += 1) {
      for (let c = 0; c < 7; c += 1) {
        const rr = r0 + r;
        const cc = c0 + c;
        const inRing = r === 0 || r === 6 || c === 0 || c === 6;
        const inCore = r >= 2 && r <= 4 && c >= 2 && c <= 4;
        markReserved(rr, cc);
        setModule(rr, cc, inRing || inCore);
      }
    }
    // Separator: one light module around the finder.
    for (let r = -1; r <= 7; r += 1) {
      for (let c = -1; c <= 7; c += 1) {
        const rr = r0 + r;
        const cc = c0 + c;
        if (rr < 0 || rr >= size || cc < 0 || cc >= size) {
          continue;
        }
        if (r === -1 || r === 7 || c === -1 || c === 7) {
          markReserved(rr, cc);
          setModule(rr, cc, false);
        }
      }
    }
  }
  function placeAlignment(center: [number, number]): void {
    const r0 = center[0] - 2;
    const c0 = center[1] - 2;
    for (let r = 0; r < 5; r += 1) {
      for (let c = 0; c < 5; c += 1) {
        const rr = r0 + r;
        const cc = c0 + c;
        const dark =
          r === 0 || r === 4 || c === 0 || c === 4 || (r === 2 && c === 2);
        markReserved(rr, cc);
        setModule(rr, cc, dark);
      }
    }
  }

  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);
  const centers = ALIGN_CENTERS[version];
  if (centers !== undefined) {
    for (let i = 0; i < centers.length; i += 1) {
      const cr = centers[i];
      for (let j = 0; j < centers.length; j += 1) {
        const cc = centers[j];
        if (cr === undefined || cc === undefined) {
          continue;
        }
        // Skip the three finder corners.
        const nearTopLeft = cr < 8 && cc < 8;
        const nearTopRight = cr < 8 && cc >= size - 8;
        const nearBottomLeft = cr >= size - 8 && cc < 8;
        if (nearTopLeft || nearTopRight || nearBottomLeft) {
          continue;
        }
        placeAlignment([cr, cc]);
      }
    }
  }
  // Timing patterns.
  for (let i = 8; i < size - 8; i += 1) {
    markReserved(6, i);
    setModule(6, i, i % 2 === 0);
    markReserved(i, 6);
    setModule(i, 6, i % 2 === 0);
  }
  // Dark module (ISO 18004 §7.8.3: fixed dark cell).
  markReserved(size - 8, 8);
  setModule(size - 8, 8, true);
  // Format info areas (reserved now, filled after data).
  for (let i = 0; i < 9; i += 1) {
    if (i !== 6) {
      markReserved(8, i);
      markReserved(i, 8);
    }
  }
  for (let i = 0; i < 8; i += 1) {
    markReserved(8, size - 1 - i);
    markReserved(size - 1 - i, 8);
  }
  // Version info (versions >= 7): two 3x6 blocks.
  if (version >= 7) {
    const bits = bchVersionInfo(version);
    for (let i = 0; i < 18; i += 1) {
      const bit = ((bits >> i) & 1) === 1;
      const r = Math.floor(i / 3);
      const c = i % 3;
      markReserved(r, size - 11 + c);
      setModule(r, size - 11 + c, bit);
      markReserved(size - 11 + c, r);
      setModule(size - 11 + c, r, bit);
    }
  }

  // --- 4. Data placement (zigzag from bottom-right, skipping reserved).
  let bitIndex = 0;
  const totalBits = final.length * 8;
  let upward = true;
  for (let c = size - 1; c > 0; c -= 2) {
    if (c === 6) {
      c = 5; // skip the timing column pair
    }
    for (let i = 0; i < size; i += 1) {
      const r = upward ? size - 1 - i : i;
      for (let k = 0; k < 2; k += 1) {
        const cc = c - k;
        const resRow = reserved[r];
        if (resRow === undefined || resRow[cc] === true) {
          continue;
        }
        let dark = false;
        if (bitIndex < totalBits) {
          const cw = Math.floor(bitIndex / 8);
          const bit = bitIndex % 8;
          const word = final[cw];
          dark = word !== undefined && ((word >> (7 - bit)) & 1) === 1;
        }
        // Mask 0: flip when (r + c) % 2 === 0 (ISO 18004 §8.8.2).
        if ((r + cc) % 2 === 0) {
          dark = !dark;
        }
        bitIndex += 1;
        setModule(r, cc, dark);
      }
    }
    upward = !upward;
  }

  // --- 5. Format info (ECC L + mask 0 = the known constant 0x77C4):
  // TWO complete 15-bit copies at EXPLICIT coordinates (ISO 18004 §7.9).
  // The previous bit-indexed loop left both copies incomplete (Greptile
  // PR #75). formatBits[i] = bit i of the 15-bit format word (bit 0 first).
  const formatBits = bchFormatInfo(EC_L, 0);
  // Copy 1 (around the top-left finder):
  for (let i = 0; i <= 5; i += 1) {
    const bit = ((formatBits >> i) & 1) === 1;
    setModule(8, i, bit); // bits 0-5: row 8, cols 0-5
    setModule(i, 8, bit); // mirrored: bits 0-5: col 8, rows 0-5
  }
  setModule(8, 7, ((formatBits >> 6) & 1) === 1); // bit 6: (8,7)
  setModule(8, 8, ((formatBits >> 7) & 1) === 1); // bit 7: (8,8)
  setModule(7, 8, ((formatBits >> 8) & 1) === 1); // bit 8: (7,8)
  for (let i = 9; i <= 14; i += 1) {
    const bit = ((formatBits >> i) & 1) === 1;
    setModule(14 - i, 8, bit); // bits 9-14: col 8, rows 5-0
  }
  // Copy 2 (top-right column + bottom-left row):
  for (let i = 0; i <= 7; i += 1) {
    const bit = ((formatBits >> i) & 1) === 1;
    setModule(size - 1 - i, 8, bit); // bits 0-7: col 8, rows size-1..size-8
  }
  for (let i = 8; i <= 14; i += 1) {
    const bit = ((formatBits >> i) & 1) === 1;
    setModule(8, size - 15 + i, bit); // bits 8-14: row 8, cols size-7..size-1
  }
  // The dark module (size-8, 8) sits between the two copy-2 halves and was
  // already set — re-assert it so the format loop cannot overwrite it.
  setModule(size - 8, 8, true);

  return {
    size: size,
    get(r: number, c: number): boolean {
      const row = modules[r];
      const cell = row === undefined ? undefined : row[c];
      return cell === true;
    },
  };
}

/** Format info: 5 data bits (ECC + mask) -> BCH(15,5) -> XOR 0x5412. */
function bchFormatInfo(ecc: number, mask: number): number {
  const data = (ecc << 3) | mask;
  let result = data << 10;
  const gen = 0x537;
  for (let i = 14; i >= 10; i -= 1) {
    if (((result >> i) & 1) === 1) {
      result = result ^ (gen << (i - 10));
    }
  }
  return ((data << 10) | result) ^ 0x5412;
}

/** Version info: 6 data bits -> BCH(18,6) with generator 0x1F25. */
function bchVersionInfo(version: number): number {
  let result = version << 12;
  const gen = 0x1f25;
  for (let i = 17; i >= 12; i -= 1) {
    if (((result >> i) & 1) === 1) {
      result = result ^ (gen << (i - 12));
    }
  }
  return (version << 12) | result;
}
