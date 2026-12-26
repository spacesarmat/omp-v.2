// i18n tests (mobile, plan task 11). Pure functions: catalogs are plain
// records, the translator is a closure - no RN runtime involved. Mirrors the
// client precedent apps/client/src/i18n/i18n.test.ts.

import { describe, expect, it } from 'vitest';
import { catalogs } from './catalog';
import { createTranslator } from './i18n';

describe('createTranslator', () => {
  it('translates known keys in the selected locale', () => {
    expect(createTranslator('ru')('torrserver.select')).toBe('Выбрать');
    expect(createTranslator('en')('torrserver.select')).toBe('Select');
    expect(createTranslator('ru')('torrserver.status.ok')).toBe('Доступен');
    expect(createTranslator('en')('torrserver.status.probing')).toBe('Checking…');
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
    expect(createTranslator('ru', injected)('only.in.en')).toBe('English only');
    expect(createTranslator('en', injected)('only.in.en')).toBe('English only');
  });
});

describe('catalogs', () => {
  it('has the TorrServer screen keys in both locales', () => {
    const required = [
      'torrserver.search',
      'torrserver.loading',
      'torrserver.empty',
      'torrserver.error',
      'torrserver.warning',
      'torrserver.manual',
      'torrserver.manual.placeholder',
      'torrserver.add',
      'torrserver.manual.invalid',
      'torrserver.select',
      'torrserver.remove',
      'torrserver.row.active',
      'torrserver.mdns.denied',
      'torrserver.kind.local',
      'torrserver.kind.lan',
      'torrserver.kind.cloud',
      'torrserver.status.ok',
      'torrserver.status.auth_required',
      'torrserver.status.self_signed',
      'torrserver.status.unreachable',
      'torrserver.status.probing',
    ];
    for (const locale of ['ru', 'en'] as const) {
      for (const key of required) {
        expect(catalogs[locale][key], `${locale}.${key}`).toBeTruthy();
      }
    }
  });

  it('keeps ru and en key sets in parity', () => {
    expect(Object.keys(catalogs.ru).sort()).toEqual(Object.keys(catalogs.en).sort());
  });

  it('has no empty values', () => {
    for (const locale of ['ru', 'en'] as const) {
      for (const key of Object.keys(catalogs[locale])) {
        expect(catalogs[locale][key], `${locale}.${key}`).not.toBe('');
      }
    }
  });
});