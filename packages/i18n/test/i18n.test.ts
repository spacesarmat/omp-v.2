import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCatalog, validatePack, pluralBucket, normalizeTag, matchSystem } from '../src/index.ts';

const ru = {
  schema: 1, code: 'ru', name: 'Russian', englishName: 'Russian', direction: 'ltr', version: 1, author: 'OMP',
  pluralRule: 'ru',
  strings: {
    'nav.home': 'Кatalog',
    'search.results.one': '{count} result-ru-one',
    'search.results.few': '{count} result-ru-few',
    'search.results.many': '{count} result-ru-many',
    'search.results.other': '{count} result-ru-other',
  },
};

const en = {
  schema: 1, code: 'en', name: 'English', englishName: 'English', direction: 'ltr', version: 1, author: 'OMP',
  pluralRule: 'en',
  strings: {
    'nav.home': 'Catalog',
    'home.greeting': 'Hello, {name}',
    'search.results.one': '{count} result',
    'search.results.other': '{count} results',
  },
};

function catalog(opts?: { custom?: typeof kk[]; storedLocale?: string | null }) {
  return createCatalog([en, ru], opts && opts.custom, 'en', opts && opts.storedLocale !== undefined ? opts.storedLocale : null);
}

const kk = {
  schema: 1, code: 'kk', name: 'KZ', englishName: 'Kazakh', direction: 'ltr', version: 1, author: 'user',
  pluralRule: 'one-other',
  strings: { 'nav.home': 'КZ-home' },
};

test('default locale is en (main language English)', () => {
  const c = catalog();
  assert.equal(c.locale(), 'en');
});

test('fallback chain active → en → ru → key', () => {
  const c = catalog({ storedLocale: 'ru' });
  // ru lacks home.greeting → falls back to en
  assert.equal(c.t('home.greeting', { name: 'Ann' }), 'Hello, Ann');
  // neither has the key → the key itself
  assert.equal(c.t('no.such.key'), 'no.such.key');
});

test('interpolation keeps missing placeholders and numbers work', () => {
  const c = catalog();
  assert.equal(c.t('home.greeting', { name: 5 }), 'Hello, 5');
  assert.equal(c.t('home.greeting'), 'Hello, {name}'); // missing param kept
});

test('pluralization ru: 1 one, 2 few, 5 many, 1.5 other', () => {
  const c = catalog({ storedLocale: 'ru' });
  assert.equal(c.t('search.results', { count: 1 }), '1 result-ru-one');
  assert.equal(c.t('search.results', { count: 2 }), '2 result-ru-few');
  assert.equal(c.t('search.results', { count: 5 }), '5 result-ru-many');
  assert.equal(c.t('search.results', { count: 1.5 }), '1.5 result-ru-other');
});

test('pluralization en: 1 one, 2 other', () => {
  const c = catalog();
  assert.equal(c.t('search.results', { count: 1 }), '1 result');
  assert.equal(c.t('search.results', { count: 2 }), '2 results');
});

test('custom pack overrides builtin and is removable', () => {
  const c = catalog({ custom: [kk], storedLocale: 'kk' });
  assert.equal(c.locale(), 'kk');
  assert.equal(c.t('nav.home'), 'КZ-home');
  // one-other plural rule
  assert.equal(pluralBucket('one-other', 1), 'one');
  assert.equal(pluralBucket('one-other', 7), 'other');
  c.removePack('kk');
  assert.equal(c.locale(), 'en'); // back to default after removing active custom
  // built-ins are immutable
  c.removePack('ru');
  assert.ok(c.available().some((l) => l.code === 'ru'));
});

test('validation: bad code / missing field rejected', () => {
  const bad = validatePack({ schema: 1, code: 'RU', name: 'x', englishName: 'x', direction: 'ltr', version: 1, pluralRule: 'en', strings: {} });
  assert.equal(bad.ok, false);
  const okRes = validatePack(ru);
  assert.equal(okRes.ok, true);
});

test('system locale matching: exact → prefix → en', () => {
  assert.equal(normalizeTag('zh_CN'), 'zh-CN');
  assert.equal(matchSystem('en-US', ['ru', 'en']), 'en');
  assert.equal(matchSystem('ru-RU', ['ru', 'en']), 'ru');
  assert.equal(matchSystem('de-DE', ['ru', 'en']), 'en');
});
