/** Pluralization without Intl.PluralRules (absent on Chromium 53).
 * Key variants: <key>.one / .few / .many / .other; if no variant exists the
 * plain key with {count} is used. Rules per docs/tasks/i18n.md §3.1. */

import type { PluralRule } from './types.ts';

/** Russian buckets exactly as specced: one (1,21,31…), few (2–4,22–24…),
 * many (0,5–20,25–30…), other (fractions). Teens 11–19 fall in the 5–20 band. */
function ruBucket(count: number): 'one' | 'few' | 'many' | 'other' {
  if (!isFinite(count) || Math.floor(count) !== count) return 'other';
  const n = Math.abs(count);
  const tail = n % 100;
  if (tail === 0) return 'many';
  if (tail === 1 || (tail >= 21 && tail % 10 === 1)) return 'one';
  if ((tail >= 2 && tail <= 4) || (tail >= 22 && tail <= 24)) return 'few';
  if (tail >= 5 && tail <= 20) return 'many';
  if (tail >= 25 && tail % 10 >= 5) return 'many';
  // tails 35–40, 45–50 etc. follow the same last-digit pattern:
  const last = tail % 10;
  if (last === 0) return 'many';
  if (last === 1) return 'one';
  if (last >= 2 && last <= 4) return 'few';
  return 'other';
}

export function pluralBucket(rule: PluralRule, count: number): 'one' | 'few' | 'many' | 'other' {
  if (rule === 'none') return 'other';
  if (rule === 'en' || rule === 'one-other') {
    if (!isFinite(count) || Math.floor(count) !== count) return 'other';
    return Math.abs(count) === 1 ? 'one' : 'other';
  }
  // rule === 'ru'
  return ruBucket(count);
}

/** Pick the variant key for a pluralizable entry. */
export function pluralKey(key: string, rule: PluralRule, count: number): string {
  const bucket = pluralBucket(rule, count);
  return key + '.' + bucket;
}
