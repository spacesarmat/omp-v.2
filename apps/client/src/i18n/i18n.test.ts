// i18n tests (app shell plan Task 3). Pure functions: catalogs are plain
// records, the translator is a closure - no DOM, no build-time steps.

import { describe, expect, it } from 'vitest';
import { catalogs } from './catalog';
import { createTranslator } from './i18n';

describe('createTranslator', () => {
  it('translates known keys in the selected locale', () => {
    expect(createTranslator('ru')('nav.catalog')).toBe('Каталог');
    expect(createTranslator('en')('nav.catalog')).toBe('Catalog');
    expect(createTranslator('ru')('nav.settings')).toBe('Настройки');
    expect(createTranslator('en')('fab.mine')).toBe('My');
  });

  it('returns the key itself for unknown keys', () => {
    expect(createTranslator('ru')('no.such.key')).toBe('no.such.key');
    expect(createTranslator('en')('no.such.key')).toBe('no.such.key');
  });

  it('falls back to English when the key is missing in the locale', () => {
    // The real catalogs are parity-checked below, so the fallback path is
    // exercised with an injected catalog (createTranslator accepts one).
    const injected = {
      ru: {} as Record<string, string>,
      en: { 'only.in.en': 'English only' },
    };
    expect(createTranslator('ru', injected)('only.in.en')).toBe(
      'English only',
    );
    expect(createTranslator('en', injected)('only.in.en')).toBe(
      'English only',
    );
  });
});

describe('catalogs', () => {
  it('has ru and en catalogs with the skeleton keys', () => {
    const required = [
      'nav.catalog',
      'nav.new',
      'nav.mine',
      'nav.remote',
      'nav.settings',
      'fab.mine',
      'screen.stub',
      'settings.language',
      'settings.language.ru',
      'settings.language.en',
    ];
    for (const locale of ['ru', 'en'] as const) {
      for (const key of required) {
        expect(catalogs[locale][key], `${locale}.${key}`).toBeTruthy();
      }
    }
  });

  it('keeps ru and en key sets in parity', () => {
    expect(Object.keys(catalogs.ru).sort()).toEqual(
      Object.keys(catalogs.en).sort(),
    );
  });

  it('has no empty values', () => {
    for (const locale of ['ru', 'en'] as const) {
      const keys = Object.keys(catalogs[locale]);
      for (const key of keys) {
        expect(catalogs[locale][key], `${locale}.${key}`).not.toBe('');
      }
    }
  });
});