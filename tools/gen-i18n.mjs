#!/usr/bin/env node
/**
 * OMP localization catalogs (docs/tasks/i18n.md §3.6).
 *
 * 1. reads packages/i18n/locales/*.json, validates schema + full ru/en;
 * 2. checks that ru and en have identical key sets (divergence = error);
 * 3. generates:
 *    - packages/i18n/src/generated/builtin.ts  — builtin packs for the web bundle;
 *    - apps/android-phone/app/src/main/assets/i18n/*.json;
 *    - apps/ios/OMP/Resources/i18n/*.json;
 * 4. --check mode validates only, writes nothing (CI).
 *
 * Запуск: node tools/gen-i18n.mjs [--check]
 */
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const LOCALES_DIR = join(ROOT, 'packages/i18n/locales');
const CHECK = process.argv.indexOf('--check') >= 0;

function fail(msg) {
  console.error('[i18n] ' + msg);
  process.exit(1);
}

/* --------------------------- read + validate --------------------------- */

const CODE_RE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
const KEY_RE = /^[a-z][a-z0-9_]*(\.[a-z0-9_-]+)+$/;
const RULES = ['ru', 'en', 'one-other', 'none'];

function validatePack(code, pack) {
  const errors = [];
  if (pack.schema !== 1) errors.push('bad schema');
  if (typeof pack.code !== 'string' || !CODE_RE.test(pack.code)) errors.push('bad code');
  if (typeof pack.name !== 'string' || !pack.name) errors.push('bad name');
  if (typeof pack.englishName !== 'string' || !pack.englishName) errors.push('bad englishName');
  if (pack.direction !== 'ltr' && pack.direction !== 'rtl') errors.push('bad direction');
  if (!Number.isInteger(pack.version) || pack.version < 1) errors.push('bad version');
  if (RULES.indexOf(pack.pluralRule) < 0) errors.push('bad pluralRule');
  if (typeof pack.strings !== 'object' || pack.strings === null) {
    errors.push('bad strings');
  } else {
    const keys = Object.keys(pack.strings);
    if (keys.length > 5000) errors.push('too many keys');
    for (const key of keys) {
      if (!KEY_RE.test(key)) errors.push('bad key: ' + key);
      const value = pack.strings[key];
      if (typeof value !== 'string') errors.push('bad value type: ' + key);
      else if (value.length > 2000) errors.push('value too long: ' + key);
    }
  }
  return errors;
}

const files = readdirSync(LOCALES_DIR).filter((f) => f.endsWith('.json'));
if (files.length === 0) fail('no packs in ' + LOCALES_DIR);

const packs = [];
const codes = new Set();
for (const file of files) {
  const path = join(LOCALES_DIR, file);
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    fail(file + ': invalid JSON — ' + e.message);
  }
  const errors = validatePack(raw.code, raw);
  if (errors.length > 0) fail(file + ': ' + errors.join('; '));
  if (codes.has(raw.code)) fail(file + ': duplicate code ' + raw.code);
  codes.add(raw.code);
  packs.push({ file, path, pack: raw });
}

// ru and en must exist and be full.
const byCode = {};
for (const entry of packs) byCode[entry.pack.code] = entry;
for (const need of ['ru', 'en']) {
  if (!byCode[need]) fail('missing builtin pack: ' + need);
}

// key-set parity ru vs en, compared on plural base keys. Languages ship
// different CLDR buckets for the same base (the ru plural rule needs
// .few/.many, en only has .one/.other), so variant suffixes are grouped
// under their base key first; a raw key-list comparison would reject
// exactly those extra Russian forms that the ru rule requires.
const PLURAL_VARIANTS = ['.zero', '.one', '.two', '.few', '.many', '.other'];
function pluralBase(key) {
  for (const suffix of PLURAL_VARIANTS) {
    if (key.length > suffix.length && key.endsWith(suffix)) {
      return key.slice(0, -suffix.length);
    }
  }
  return key;
}
function baseKeys(pack) {
  const bases = new Set();
  for (const key of Object.keys(pack.strings)) bases.add(pluralBase(key));
  return Array.from(bases).sort();
}
const ruKeys = baseKeys(byCode.ru.pack);
const enKeys = baseKeys(byCode.en.pack);
if (ruKeys.join('|') !== enKeys.join('|')) {
  const missingInEn = ruKeys.filter((k) => enKeys.indexOf(k) < 0);
  const missingInRu = enKeys.filter((k) => ruKeys.indexOf(k) < 0);
  fail('key sets diverge: in ru not in en: [' + missingInEn.join(', ') + '] | in en not in ru: [' + missingInRu.join(', ') + ']');
}

// Placeholder parity: for every shared key, each pack must use the same
// {placeholders} as the en pack, otherwise runtime interpolation breaks.
const PLACEHOLDER_RE = /\{[A-Za-z0-9_]+\}/g;
const enStrings = byCode.en.pack.strings;
for (const entry of packs) {
  if (entry.pack.code === 'en') continue;
  const strings = entry.pack.strings;
  for (const key of Object.keys(strings).sort()) {
    const reference = enStrings[key];
    if (typeof reference !== 'string') continue;
    const expected = (reference.match(PLACEHOLDER_RE) || []).sort().join(',');
    const actual = (strings[key].match(PLACEHOLDER_RE) || []).sort().join(',');
    if (expected !== actual) {
      fail('placeholder mismatch: ' + entry.pack.code + ':' + key + ' expected [' + expected + '] got [' + actual + ']');
    }
  }
}

if (CHECK) {
  console.log('[i18n] check ok: ' + packs.length + ' pack(s), ' + ruKeys.length + ' base key(s) ru/en parity');
  process.exit(0);
}

/* --------------------------- generate outputs --------------------------- */

function jsString(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
}

const sorted = packs.slice().sort((a, b) => (a.pack.code < b.pack.code ? -1 : 1));

let out = [
  '/* AUTOGENERATED by tools/gen-i18n.mjs — не править вручную. */',
  'import type { LocalePack } from \'../types.ts\';',
  '',
  '/** Builtin locale packs shipped in the web bundle (author: OMP). */',
  'export const BUILTIN_PACKS: LocalePack[] = [',
];
for (const entry of sorted) {
  out.push('  ' + jsString(entry.pack) + ',');
}
out.push('];');
out.push('');

const builtinPath = join(ROOT, 'packages/i18n/src/generated/builtin.ts');
mkdirSync(dirname(builtinPath), { recursive: true });
writeFileSync(builtinPath, out.join('\n'), 'utf8');
console.log('[i18n] packages/i18n/src/generated/builtin.ts (' + sorted.length + ' pack(s))');

// platform copies (android assets + ios resources)
for (const entry of sorted) {
  const android = join(ROOT, 'apps/android-phone/app/src/main/assets/i18n/' + entry.pack.code + '.json');
  mkdirSync(dirname(android), { recursive: true });
  writeFileSync(android, JSON.stringify(entry.pack, null, 2) + '\n', 'utf8');

  const ios = join(ROOT, 'apps/ios/OMP/Resources/i18n/' + entry.pack.code + '.json');
  mkdirSync(dirname(ios), { recursive: true });
  writeFileSync(ios, JSON.stringify(entry.pack, null, 2) + '\n', 'utf8');
}
console.log('[i18n] platform copies written (android assets, ios resources)');
