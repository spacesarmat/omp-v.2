import { detectCapabilities, detectPlatform } from '@omp/core';
import type { Capabilities, PlatformDescriptor, PlatformEnv, StorageAdapter } from '@omp/core';
import { createKeyController } from './keys.ts';
import type { KeyController } from './keys.ts';
import { createLifecycle, isTizen, isWebOS } from './lifecycle.ts';
import type { Lifecycle } from './lifecycle.ts';
import { createWebStorage } from './storage.ts';

export { createBackPressCounter } from './keys.ts';

/**
 * Платформенный фасад для webOS и Tizen.
 *
 * Приложение получает отсюда всё платформенно-зависимое и больше не трогает
 * window/navigator напрямую. Это упрощает портирование и тесты.
 */
export interface WebPlatform {
  platform: PlatformDescriptor;
  capabilities: Capabilities;
  storage: StorageAdapter;
  keys: KeyController;
  lifecycle: Lifecycle;
  isTv(): boolean;
  dispose(): void;
}

/** Собирает PlatformEnv из браузерного окружения. */
export function readPlatformEnv(target: Window): PlatformEnv {
  return {
    userAgent: target.navigator ? target.navigator.userAgent : '',
    hasWebOS: isWebOS(target),
    hasTizen: isTizen(target),
  };
}

export interface WebPlatformOptions {
  /**
   * Browser preview mode: when the UA does not identify a real TV, present
   * the app as a webOS TV so the focus-driven layout can be exercised in a
   * normal desktop browser. Real webOS/Tizen detection is never touched.
   */
  preview?: boolean;
}

export function createWebPlatform(target?: Window, opts?: WebPlatformOptions): WebPlatform {
  const win = target ? target : window;
  let platform = detectPlatform(readPlatformEnv(win));
  // Preview override: only the generic touch fallback (android-phone, which
  // also covers the "Unknown" UA) is rewritten to a TV; a real webOS/Tizen
  // detection keeps its identity and form factor.
  if (opts && opts.preview === true && platform.id === 'android-phone') {
    platform = {
      id: 'webos',
      formFactor: 'tv',
      name: 'LG webOS (browser preview)',
      osVersion: null,
    };
  }
  const capabilities = detectCapabilities(platform);
  const keys = createKeyController(win, { preventDefault: true });
  const lifecycle = createLifecycle(win);

  return {
    platform,
    capabilities,
    storage: createWebStorage(win),
    keys,
    lifecycle,
    isTv(): boolean {
      return platform.formFactor === 'tv';
    },
    dispose(): void {
      keys.dispose();
      lifecycle.dispose();
    },
  };
}
