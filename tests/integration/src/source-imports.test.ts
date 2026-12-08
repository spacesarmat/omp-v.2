import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// The contracts/core packages compile with `moduleResolution: Bundler`
// (see the SDD ledger ruling for Task 2), which ACCEPTS extensionless
// relative imports — but the emitted dist runs under real Node, where they
// fail with ERR_MODULE_NOT_FOUND. The global constraint (explicit `.js`
// relative extensions) is therefore enforced here as a regression guard.
const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
const SCAN_DIRS = ['core', 'contracts', 'tests'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'generated', '.git']);

function collectTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) collectTsFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

// Matches `from './x'`, `import('./x')` and `import './x'` where the
// specifier is relative (starts with a dot).
const RELATIVE_SPECIFIER =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"](\.[^'"]+)['"]/g;

describe('relative imports carry explicit .js extensions', () => {
  it('every relative import/export in core/, contracts/ and tests/ ends in .js', () => {
    const offenders: string[] = [];
    for (const base of SCAN_DIRS) {
      for (const file of collectTsFiles(join(REPO_ROOT, base))) {
        // Strip comments so prose like "re-exported from './old'" cannot
        // produce a false positive.
        const source = readFileSync(file, 'utf8')
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/\/\/[^\n]*/g, '');
        for (const match of source.matchAll(RELATIVE_SPECIFIER)) {
          const specifier = match[1];
          if (specifier !== undefined && !specifier.endsWith('.js')) {
            offenders.push(`${file}: ${specifier}`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});