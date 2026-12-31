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
      // Backend-auth section keys (task 12).
      'omp.backend.title',
      'omp.backend.not_authed',
      'omp.backend.authed',
      'omp.backend.logout',
      'omp.backend.url.placeholder',
      'omp.backend.save',
      'omp.backend.email.placeholder',
      'omp.backend.send_code',
      'omp.backend.code.placeholder',
      'omp.backend.verify',
      'omp.backend.error.invalid_url',
      'omp.backend.error.no_url',
      'omp.backend.error.invalid_email',
      'omp.backend.error.invalid_code',
      'omp.backend.error.code_expired',
      'omp.backend.error.rate_limited',
      'omp.backend.error.network',
      'omp.backend.error.bad_response',
      'omp.backend.error.http',
      'omp.backend.error.unknown',
      'omp.backend.sync.device_conflict',
      // Task 13 credential + fingerprint confirmation keys.
      'auth.title',
      'auth.login.placeholder',
      'auth.password.placeholder',
      'auth.error',
      'auth.pending',
      'auth.submit',
      'auth.cancel',
      'torrserver.trust.title',
      'torrserver.trust.fingerprint',
      'torrserver.trust.pending',
      'torrserver.trust.confirm',
      'torrserver.trust.error',
      'torrserver.trust.cancel',
      // Parsers+billing task §5.4 per-source rename/edit keys.
      'torrserver.rename',
      'torrserver.edit.name',
      'torrserver.edit.url',
      'torrserver.edit.save',
      'torrserver.edit.cancel',
      'torrserver.edit.invalid',
      'torrserver.edit.required',
      // Mobile parsers-search task 3: search section keys (form, results,
      // sort chips, handoff outcome feedback).
      'torrserver.search.title',
      'torrserver.search.placeholder',
      'torrserver.search.submit',
      'torrserver.search.empty',
      'torrserver.search.partial',
      'torrserver.search.download',
      'torrserver.search.noSource',
      'torrserver.search.sort.seeds',
      'torrserver.search.sort.peers',
      'torrserver.search.sort.date',
      'torrserver.search.sort.size',
      'torrserver.search.pending',
      'torrserver.search.added',
      'torrserver.search.error',
      'torrserver.search.registryError',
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