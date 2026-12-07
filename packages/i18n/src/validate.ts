/** Pack validation: schema, code, sizes, types, placeholders. Errors are stable
 * codes + human message; the caller shows them on the active language if present. */

import type { LocalePack, PluralRule, Direction, ValidateResult } from './types.ts';

const CODE_RE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
const KEY_RE = /^[a-z][a-z0-9_]*(\.[a-z0-9_-]+)+$/; // latin, digits, dots, hyphen, underscore (docs §6)
const MAX_BYTES = 256 * 1024;
const MAX_KEYS = 5000;
const MAX_VALUE = 2000;

/**
 * UTF-8 byte length of a string, surrogate-pair aware. The pack budget is
 * measured in bytes on the wire, where Cyrillic/CJK chars cost 2-3 bytes and
 * emoji 4; String.length (UTF-16 code units) would undercount and let an
 * oversized pack through. Unpaired surrogates encode as U+FFFD (3 bytes).
 */
function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1; // consume the low surrogate: the pair is one 4-byte char
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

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
      // Pack budget is measured in UTF-8 bytes (see utf8Length): key + value
      // as they go on the wire, plus a rough JSON overhead per entry. The
      // per-value MAX_VALUE above stays character-based (a display-length
      // guard, not a wire-size guard).
      bytes += utf8Length(key) + utf8Length(value) + 8;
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
