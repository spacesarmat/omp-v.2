// Backup delivery helper tests (ADR-030 app-wiring slice 2, Task 13).
// Pure module - no DOM (delivery lives in SettingsScreen). Chromium 53
// baseline: no async/await, no optional chaining, no nullish coalescing,
// no object spread.
import { describe, expect, it } from 'vitest';
import { EXPORT_FORMAT, type ExportBundle } from '@omp/userdata';
import {
  formatBackupJson,
  shouldShowSummary,
  summarizeBackup,
} from './backupDelivery';

// Two-store bundle fixture (brief test case 1: 1-2 stores).
function makeBundle(stores: Record<string, unknown[]>): ExportBundle {
  return {
    format: EXPORT_FORMAT,
    schemaVersion: 1,
    exportedAt: 1700000000000,
    stores: stores,
  };
}

describe('formatBackupJson', () => {
  it('serializes the bundle as valid newline-containing indented JSON', () => {
    const bundle = makeBundle({
      progress: [{ id: 'a' }, { id: 'b' }],
      history: [],
    });
    const text = formatBackupJson(bundle);
    // Newlines present (2-indent formatting), not a single-line string.
    expect(text.indexOf('\n')).toBeGreaterThan(-1);
    // Valid JSON that round-trips to the exact bundle.
    expect(JSON.parse(text)).toEqual(JSON.parse(JSON.stringify(bundle)));
  });
});

describe('summarizeBackup', () => {
  it('lists every store name with its row count', () => {
    const bundle = makeBundle({
      progress: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
      history: [],
      watchlist: [{ id: 'z' }],
    });
    const summary = summarizeBackup(bundle);
    expect(summary).toContain('progress: 3 rows');
    expect(summary).toContain('history: 0 rows');
    expect(summary).toContain('watchlist: 1 rows');
  });
});

describe('shouldShowSummary', () => {
  it('threshold: exactly 200000 chars is false, 200001 is true', () => {
    expect(shouldShowSummary('a'.repeat(200000))).toBe(false);
    expect(shouldShowSummary('a'.repeat(200001))).toBe(true);
  });
});
