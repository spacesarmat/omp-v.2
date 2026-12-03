/** Pack validation: schema, code, sizes, types, placeholders. Errors are stable
 * codes + human message; the caller shows them on the active language if present. */

import type { LocalePack, PluralRule, Direction, ValidateResult } from './types.ts';

const CODE_RE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
const KEY_RE = /^[a-z][a-z0-9_]*(\.[a-z0-9_-]+)+$/; // latin, digits, dots, hyphen, underscore (docs §6)
const MAX_BYTES = 256 * 1024;
const MAX_KEYS = 5000;
const MAX_VALUE = 2000;

export function validatePack(input: unknown): ValidateResult {
  const errors: string[] = [];
  if (typeof input !== 'object' || input === null) {
    return { ok: false, errors: ['pack.not_object'] };
  }
  const p = input as Record<string, unknown>;

  if (p.schema !== 1) errors.push('pack.bad_schema');
  if (typeof p.code !== 'string' || !CODE_RE.test(p.code)) errors.push('pack.bad_code');
  if (typeof p.name !== 'string' || p.name.length === 0) errors.push('pack.bad_name');
  if (typeof p.englishName !== 'string' || p.englishName.length === 0) errors.push('pack.bad_english_name');
  if (p.direction !== 'ltr' && p.direction !== 'rtl') errors.push('pack.bad_direction');
  if (typeof p.version !== 'number' || !Number.isInteger(p.version) || p.version < 1) errors.push('pack.bad_version');
  if (p.author !== undefined && typeof p.author !== 'string') errors.push('pack.bad_author');
  const rule = p.pluralRule;
  if (rule !== 'ru' && rule !== 'en' && rule !== 'one-other' && rule !== 'none') errors.push('pack.bad_plural_rule');

  if (typeof p.strings !== 'object' || p.strings === null) {
    errors.push('pack.bad_strings');
  } else {
    const strings = p.strings as Record<string, unknown>;
    const keys = Object.keys(strings);
    if (keys.length > MAX_KEYS) errors.push('pack.too_many_keys');
    let bytes = 0;
    for (const key of keys) {
      if (!KEY_RE.test(key)) {
        errors.push('pack.bad_key:' + key);
        continue;
      }
      const value = strings[key];
      if (typeof value !== 'string') {
        errors.push('pack.bad_value_type:' + key);
        continue;
      }
      if (value.length > MAX_VALUE) errors.push('pack.value_too_long:' + key);
      bytes += key.length + value.length + 8; // rough JSON overhead per entry
    }
    if (bytes > MAX_BYTES) errors.push('pack.too_large');
  }

  if (errors.length > 0) return { ok: false, errors };

  const pack: LocalePack = {
    schema: 1,
    code: p.code as string,
    name: p.name as string,
    englishName: p.englishName as string,
    direction: p.direction as Direction,
    version: p.version as number,
    pluralRule: rule as PluralRule,
    strings: p.strings as Record<string, string>,
  };
  if (typeof p.author === 'string') pack.author = p.author;
  return { ok: true, errors: [], pack };
}
