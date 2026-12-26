// Translator factory (mobile, plan task 11). Pure closure over the catalogs:
// lookup order is selected locale -> English -> the key itself (client
// precedent apps/client/src/i18n/i18n.ts). No interpolation in v1. Mobile has
// no language settings store yet, so DEFAULT_LANGUAGE pins the screen locale
// until a settings slice lands.

import type { Language } from './catalog';
import { catalogs } from './catalog';

export type Translate = (key: string) => string;

export const DEFAULT_LANGUAGE: Language = 'ru';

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