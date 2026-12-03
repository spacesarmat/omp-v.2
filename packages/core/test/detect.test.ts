import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectPlatform, detectCapabilities } from '../src/index.ts';

test('LG webOS определяется как tv-платформа', () => {
  const lg = detectPlatform({
    userAgent:
      'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) ' +
      'Chrome/68.0.3440.106 Safari/537.36 WebAppManager',
  });
  assert.equal(lg.id, 'webos');
  assert.equal(lg.formFactor, 'tv');
  assert.equal(lg.osVersion, null);
});

test('Samsung Tizen: версия ОС извлекается из UA', () => {
  const tizen = detectPlatform({
    userAgent:
      'Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.0) AppleWebKit/537.36 (KHTML, like Gecko) ' +
      '85.0.4183.93/6.0 TV Safari/537.36',
  });
  assert.equal(tizen.id, 'tizen');
  assert.equal(tizen.formFactor, 'tv');
  assert.equal(tizen.osVersion, '6.0');
});

test('Android Phone vs Android TV различаются по UA', () => {
  const phone = detectPlatform({
    userAgent:
      'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) ' +
      'Chrome/116.0.0.0 Mobile Safari/537.36',
  });
  assert.equal(phone.id, 'android-phone');
  assert.equal(phone.formFactor, 'touch');
  assert.equal(phone.osVersion, '13');

  const tv = detectPlatform({
    userAgent:
      'Mozilla/5.0 (Linux; Android 9; BRAVIA 4K GB ATV3 Build/PTT1.190515.001) ' +
      'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/74.0.3729.0 Safari/537.36',
  });
  assert.equal(tv.id, 'android-tv');
  assert.equal(tv.formFactor, 'tv');
});

test('наличие window.webOS перекрывает UA', () => {
  const result = detectPlatform({ userAgent: 'Mozilla/5.0', hasWebOS: true });
  assert.equal(result.id, 'webos');
});

test('неизвестное окружение падает в безопасный touch-фолбэк', () => {
  const result = detectPlatform({ userAgent: 'SomeUnknownAgent/1.0' });
  assert.equal(result.id, 'android-phone');
  assert.equal(result.formFactor, 'touch');
});

test('возможности: у ТВ навигация фокусом, у телефона touch', () => {
  const tv = detectCapabilities({ id: 'tizen', formFactor: 'tv', name: 'Tizen', osVersion: null });
  assert.equal(tv.focusNavigation, true);
  assert.deepEqual(tv.inputs, ['remote', 'keyboard']);

  const phone = detectCapabilities({
    id: 'android-phone',
    formFactor: 'touch',
    name: 'Android Phone',
    osVersion: '13',
  });
  assert.equal(phone.focusNavigation, false);
  assert.ok(phone.inputs.indexOf('touch') >= 0);
});
