import type { PlatformDescriptor, PlatformEnv } from '../types.ts';

/**
 * Определение платформы по окружению.
 *
 * Функция чистая и не обращается к глобальным объектам: окружение передаётся
 * аргументом. За счёт этого её поведение полностью покрывается юнит-тестами
 * (см. packages/core/test/detect.test.ts).
 */
export function detectPlatform(env: PlatformEnv): PlatformDescriptor {
  const ua = env.userAgent || '';

  if (env.hasWebOS === true || /Web0S|webOS|LG Browser/i.test(ua)) {
    return {
      id: 'webos',
      formFactor: 'tv',
      name: 'LG webOS',
      osVersion: matchVersion(ua, /Web0S[^)]*?(\d+(?:\.\d+)+)/i) || matchVersion(ua, /webOS\/(\d+(?:\.\d+)*)/i),
    };
  }

  if (env.hasTizen === true || /\bTizen\b/i.test(ua)) {
    return {
      id: 'tizen',
      formFactor: 'tv',
      name: 'Samsung Tizen',
      osVersion: matchVersion(ua, /Tizen\s+(\d+(?:\.\d+)*)/i),
    };
  }

  if (/iPhone|iPad|iPod/i.test(ua)) {
    const iosVersion = matchVersion(ua, /OS\s+(\d+(?:[_.]\d+)*)/i);
    return {
      id: 'ios',
      formFactor: 'touch',
      name: /iPad/i.test(ua) ? 'iPadOS' : 'iOS',
      osVersion: iosVersion ? iosVersion.split('_').join('.') : null,
    };
  }

  if (/Android/i.test(ua)) {
    const isTv = /Android\s*TV|\bTV\b|AFT[A-Z0-9]*|BRAVIA|SmartTV/i.test(ua);
    return {
      id: isTv ? 'android-tv' : 'android-phone',
      formFactor: isTv ? 'tv' : 'touch',
      name: isTv ? 'Android TV' : 'Android Phone',
      osVersion: matchVersion(ua, /Android\s+(\d+(?:\.\d+)*)/i),
    };
  }

  // Неизвестное окружение считаем телефоном: touch-интерфейс безопаснее,
  // чем ТВ-раскладка на устройстве без пульта.
  return { id: 'android-phone', formFactor: 'touch', name: 'Unknown (touch fallback)', osVersion: null };
}

function matchVersion(source: string, pattern: RegExp): string | null {
  const match = pattern.exec(source);
  return match && match[1] ? match[1] : null;
}
