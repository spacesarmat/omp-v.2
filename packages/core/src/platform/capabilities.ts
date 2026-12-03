import type { Capabilities, PlatformDescriptor } from '../types.ts';

/**
 * Возможности устройства выводятся из платформы, а не задаются вручную в каждом
 * приложении: одно место правды для всей платформенной матрицы.
 */
export function detectCapabilities(platform: PlatformDescriptor): Capabilities {
  const isTv = platform.formFactor === 'tv';
  return {
    inputs: isTv ? ['remote', 'keyboard'] : ['touch', 'mouse', 'keyboard'],
    focusNavigation: isTv,
    storageAvailable: true,
  };
}
