// Backup export delivery helpers (ADR-030 app-wiring slice 2, Task 13).
// PURE module - no DOM: SettingsScreen owns the delivery itself (blob
// download on desktop, read-only overlay on tv/mobile, design section 6.3).
// Chromium 53 baseline: no numeric separators (ES2021), no Object.entries
// (ES2017), no padStart - explicit loops and concatenation only.

import type { ExportBundle } from '@omp/userdata';

// Overlay summary threshold (design section 6.3: a bundle over ~200 KB shows
// a stores+rows summary instead of the full JSON text). Plain number: numeric
// separators are NOT available in Chromium 53.
export const SUMMARY_THRESHOLD_CHARS = 200000;

// Full backup JSON with stable indentation. The service's exportBackup()
// already returns this exact shape; kept here as the pure, testable contract
// (the native-delivery follow-up can reuse it without the service seam).
export function formatBackupJson(bundle: ExportBundle): string {
  return JSON.stringify(bundle, null, 2);
}

// Language-neutral technical summary: one "name: N rows" line per store, in
// bundle.stores key order (Object.keys - Object.entries is ES2017).
export function summarizeBackup(bundle: ExportBundle): string {
  const names = Object.keys(bundle.stores);
  const lines: string[] = [];
  for (let i = 0; i < names.length; i += 1) {
    const name = names[i];
    if (name === undefined) {
      continue;
    }
    const rows = bundle.stores[name];
    const count = rows === undefined ? 0 : rows.length;
    lines.push(name + ': ' + String(count) + ' rows');
  }
  return lines.join('\n');
}

// True when the formatted JSON text exceeds the ~200 KB overlay threshold.
export function shouldShowSummary(text: string): boolean {
  return text.length > SUMMARY_THRESHOLD_CHARS;
}
