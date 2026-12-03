/** Catalog: merged packs, fallback chain active → en → ru → key, {param}
 * interpolation with one-time warning per missing name, plural variants. */

import type { I18n, LocaleInfo, LocalePack } from './types.ts';
import { interpolate } from './interpolate.ts';
import { pluralBucket } from './plural.ts';

export function createCatalog(
  builtin: LocalePack[],
  custom: LocalePack[] | undefined,
  systemLocaleCode: string,
  storedLocale: string | null | undefined,
  onPersistLocale?: (code: string) => void,
): I18n {
  const packs = new Map<string, LocalePack>();
  for (const pack of builtin) packs.set(pack.code, pack);
  if (custom) {
    for (const pack of custom) packs.set(pack.code, pack); // custom overrides builtin code
  }

  const warned = new Set<string>(); // one warning per missing param name

  function pick(code: string | null): boolean {
    return code !== null && packs.has(code);
  }

  let current: string;
  if (storedLocale && pick(storedLocale)) current = storedLocale;
  else if (pick(systemLocaleCode)) current = systemLocaleCode;
  else current = 'en';

  const chain = (): string[] => {
    const out: string[] = [current];
    if (out.indexOf('en') < 0) out.push('en');
    if (out.indexOf('ru') < 0) out.push('ru');
    return out;
  };

  function warnMissing(name: string, key: string): void {
    if (!warned.has(name)) {
      warned.add(name);
      console.warn('[i18n] missing param {' + name + '} for key ' + key);
    }
  }

  return {
    locale(): string {
      return current;
    },
    setLocale(code: string): void {
      if (pick(code)) {
        current = code;
        if (onPersistLocale) onPersistLocale(code);
      }
    },
    t(key: string, params?: Record<string, string | number>): string {
      const hasCount = params !== undefined && params.count !== undefined;
      const count = hasCount ? Number(params!.count) : 1;
      for (const code of chain()) {
        const pack = packs.get(code);
        if (pack === undefined) continue;
        let value = pack.strings[key];
        if (value === undefined && hasCount) {
          // plural variant by this pack's rule, whenever a count was supplied
          value = pack.strings[key + '.' + pluralBucket(pack.pluralRule, count)];
        }
        if (value === undefined) continue;
        return interpolate(value, params, (name: string) => warnMissing(name, key));
      }
      // the key itself is the last fallback
      return key;
    },
    available(): LocaleInfo[] {
      const out: LocaleInfo[] = [];
      for (const pack of packs.values()) {
        out.push({
          code: pack.code,
          name: pack.name,
          englishName: pack.englishName,
          builtin: pack.author === 'OMP',
        });
      }
      return out;
    },
    addPack(pack: LocalePack): void {
      packs.set(pack.code, pack);
    },
    removePack(code: string): void {
      const pack = packs.get(code);
      if (pack === undefined || pack.author === 'OMP') return; // built-ins are immutable
      packs.delete(code);
      if (current === code) current = 'en';
    },
  };
}
