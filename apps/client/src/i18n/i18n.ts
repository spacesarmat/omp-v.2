// Translator factory (app shell plan Task 3). Pure closure over the
// catalogs: lookup order is selected locale -> English -> the key itself
// (decision 4: English fallback). No interpolation in v1.
//
// Chromium 53 baseline: no optional chaining, no nullish coalescing (repo
// rule). The optional catalogs parameter exists so tests can exercise the
// fallback path without breaking the real ru/en parity check (ruling,
// Task 3).

import type { Language } from '../settings/settings';
import { catalogs } from './catalog';

export type Translate = (key: string) => string;

export function createTranslator(
  locale: Language,
  active: Record<Language, Record<string, string>> = catalogs,
): Translate {
  const selected = active[locale];
  const fallback = active.en;
  return (key: string): string => {
    const inLocale = selected[key];
    if (typeof inLocale === 'string') {
      return inLocale;
    }
    const inFallback = fallback[key];
    if (typeof inFallback === 'string') {
      return inFallback;
    }
    return key;
  };
}