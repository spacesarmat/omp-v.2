// Pure-logic foundation for the mobile catalog hero/rows (redesign Task 1):
// hero chip picking, rotation index, row grouping. No RN runtime, no state —
// deterministic helpers unit-tested in catalog-hero.test.ts.

import type { Chip } from '../../../client/src/tmdb/catalog';

// Hero shows at most 5 chips (redesign brief); count requests are clamped.
const HERO_CHIP_MAX = 5;

// First `count` chips, deduped by key (first occurrence wins), capped at 5.
export function pickHeroChips(chips: Chip[], count: number): Chip[] {
  const picked: Chip[] = [];
  const seen = new Set<string>();
  const limit = Math.min(count, HERO_CHIP_MAX);
  for (const chip of chips) {
    if (picked.length >= limit) {
      break;
    }
    if (seen.has(chip.key)) {
      continue;
    }
    seen.add(chip.key);
    picked.push(chip);
  }
  return picked;
}

// Wrap-around rotation: (current + 1) mod length; length <= 0 -> 0.
export function nextHeroIndex(current: number, length: number): number {
  if (length <= 0) {
    return 0;
  }
  return (current + 1) % length;
}

// Group chips into full rows of `rowSize`. A trailing partial row is kept
// only when it has >= rowSize/2 chips; smaller tails are dropped. When
// `keepShortTail` is true (caller knows pagination ended), a below-threshold
// tail is kept too, pushed once as the final row.
export function buildRows(
  chips: Chip[],
  rowSize: number,
  keepShortTail = false,
): Chip[][] {
  if (rowSize <= 0) {
    return [];
  }
  const rows: Chip[][] = [];
  for (let start = 0; start < chips.length; start += rowSize) {
    const row = chips.slice(start, start + rowSize);
    if (row.length < rowSize && row.length * 2 < rowSize && !keepShortTail) {
      break; // tail below the 50% threshold: drop it (keep when pagination ended)
    }
    rows.push(row);
  }
  return rows;
}