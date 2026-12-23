import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// ADR-030 slice 2: production code must stay free of arbitrary-precision
// integers. Forbidden tokens (case-sensitive):
//   BigInt              wrapper name; /BigInt/ also covers BigInt64Array
//                       via substring match (BigUint64Array does NOT contain
//                       "BigInt" — it needs its own pattern below)
//   \bbigint\b          bigint primitive type annotation
//   \d+n\b              decimal bigint literal (e.g. 123n)
//   0[xX][0-9a-fA-F_]+n\b  hex bigint literal — both prefix cases (0x/0X)
//                       and _ separators (e.g. 0xffn, 0XFFn, 0xFF_FFn)
//   BigUint64Array      unsigned 64-bit typed array
// Scan set mirrors tsconfig.json exclude: all src/**/*.ts except
// *.test.ts and *.testutil.ts.
const FORBIDDEN: RegExp[] = [
  /BigInt/,
  /\bbigint\b/,
  /\d+n\b/,
  /0[xX][0-9a-fA-F_]+n\b/,
  /BigUint64Array/,
];

export function findBigIntViolations(text: string): string[] {
  const found: string[] = [];
  for (const re of FORBIDDEN) {
    const m = text.match(re);
    if (m !== null) found.push(m[0]);
  }
  return found;
}

function productionFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) {
      productionFiles(p, acc);
    } else if (p.endsWith('.ts') && !p.endsWith('.test.ts') && !p.endsWith('.testutil.ts')) {
      acc.push(p);
    }
  }
  return acc;
}

describe('bigint guard', () => {
  it('finds violations in fixture text (non-vacuous)', () => {
    expect(findBigIntViolations('const x = 123n;')).toEqual(['123n']);
    expect(findBigIntViolations('BigInt(5)')).toEqual(['BigInt']);
    expect(findBigIntViolations('let y: bigint;')).toEqual(['bigint']);
    expect(findBigIntViolations('const z = 0xffn;')).toEqual(['0xffn']);
    // Widened hex pattern (CodeRabbit PR #69): uppercase prefix and _
    // separators are still bigint literals.
    expect(findBigIntViolations('const x = 0XFFn;')).toEqual(['0XFFn']);
    expect(findBigIntViolations('const x = 0xFF_FFn;')).toEqual(['0xFF_FFn']);
    // Typed arrays pinned explicitly: BigInt64Array via /BigInt/ substring,
    // BigUint64Array via its own pattern.
    expect(findBigIntViolations('const t = new BigInt64Array(8);')).toEqual(['BigInt']);
    expect(findBigIntViolations('const u = new BigUint64Array(8);')).toEqual(['BigUint64Array']);
    expect(findBigIntViolations('clean code')).toEqual([]);
  });

  it('scans all production files and finds zero violations', () => {
    const srcDir = join(process.cwd(), 'src');
    const files = productionFiles(srcDir);
    expect(files.length).toBeGreaterThan(10); // sanity: scan set non-trivial
    for (const f of files) {
      const violations = findBigIntViolations(readFileSync(f, 'utf8'));
      expect(violations, `${f}: ${violations.join(', ')}`).toEqual([]);
    }
  });
});
