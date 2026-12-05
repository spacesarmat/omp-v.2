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

export function createWebPlatform(target?: Window): WebPlatform {
  const win = target ? target : window;
  const platform = detectPlatform(readPlatformEnv(win));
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
