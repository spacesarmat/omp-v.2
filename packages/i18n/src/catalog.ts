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
  // Two layers: builtins are immutable origin; every addPack() lands in the
  // override layer. A code present in both is served merged - override
  // strings win key by key, built-in strings fill the gaps - so a partial
  // custom pack can no longer erase the shipped text of that code.
  const builtins = new Map<string, LocalePack>();
  const overrides = new Map<string, LocalePack>();
  for (const pack of builtin) builtins.set(pack.code, pack);
  if (custom) {
    for (const pack of custom) overrides.set(pack.code, pack);
  }
  // Merged views are derived state: cached per code and dropped whenever a
  // layer changes, so t() never re-merges on every call.
  const mergedViews = new Map<string, LocalePack>();

  function effective(code: string): LocalePack | undefined {
    const base = builtins.get(code);
    const over = overrides.get(code);
    if (base === undefined) return over;
    if (over === undefined) return base;
    let view = mergedViews.get(code);
    if (view === undefined) {
      const strings: Record<string, string> = {};
      Object.assign(strings, base.strings); // no object spread: Chromium 56 target
      Object.assign(strings, over.strings);
      view = {
        schema: over.schema,
        code: over.code,
        name: over.name,
        englishName: over.englishName,
        direction: over.direction,
        version: over.version,
        author: over.author,
        pluralRule: over.pluralRule,
        strings: strings,
      };
      mergedViews.set(code, view);
    }
    return view;
  }

  const warned = new Set<string>(); // one warning per missing param name

  function pick(code: string | null): boolean {
    return code !== null && (builtins.has(code) || overrides.has(code));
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
        const pack = effective(code);
        if (pack === undefined) continue;
        const strings = pack.strings;
        let value: string | undefined;
        if (hasCount) {
          // A counted call asks for the plural variant first: a plain
          // "{count} results" key must not shadow the language-specific
          // form for that count.
          const variant = key + '.' + pluralBucket(pack.pluralRule, count);
          if (Object.prototype.hasOwnProperty.call(strings, variant)) {
            value = strings[variant];
          }
        }
        if (value === undefined && Object.prototype.hasOwnProperty.call(strings, key)) {
          // Own-property reads only: inherited members such as
          // Object.prototype.constructor must fall through to the key
          // fallback instead of being interpolated as a translation.
          value = strings[key];
        }
        if (value === undefined) continue;
        return interpolate(value, params, (name: string) => warnMissing(name, key));
      }
      // the key itself is the last fallback
      return key;
    },
    available(): LocaleInfo[] {
      const out: LocaleInfo[] = [];
      const seen = new Set<string>();
      // Origin decides the builtin flag, not the optional author field: a
      // user pack claiming author 'OMP' is not built-in, and a built-in pack
      // with another author still is. Codes covered by both layers are
      // listed once, from the builtin layer, with the merged view's names.
      for (const pack of builtins.values()) {
        seen.add(pack.code);
        const view = effective(pack.code)!; // built-in codes always resolve
        out.push({
          code: pack.code,
          name: view.name,
          englishName: view.englishName,
          builtin: true,
        });
      }
      for (const pack of overrides.values()) {
        if (seen.has(pack.code)) continue;
        out.push({
          code: pack.code,
          name: pack.name,
          englishName: pack.englishName,
          builtin: false,
        });
      }
      return out;
    },
    addPack(pack: LocalePack): void {
      // Runtime additions are overrides, even when they reuse a built-in
      // code: the builtin layer stays untouched underneath and keeps
      // filling the gaps of an incomplete pack.
      overrides.set(pack.code, pack);
      mergedViews.delete(pack.code);
    },
    removePack(code: string): void {
      // Only the override layer is removable; built-ins are immutable.
      // Removing an override of a built-in code restores the pure
      // built-in (the code stays available); a code that disappears
      // entirely resets the active locale.
      if (!overrides.has(code)) return;
      overrides.delete(code);
      mergedViews.delete(code);
      if (current === code && !pick(code)) current = 'en';
    },
  };
}
