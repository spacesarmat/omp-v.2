import type { PlatformDescriptor } from '../types.ts';

/** События уровня приложения. Расширяйте здесь — не в приложениях. */
export type AppEvents = {
  'app:ready': { platform: PlatformDescriptor };
  'app:failed': { platform: PlatformDescriptor; modules: string[] };
  'app:stopped': { reason: string; failed: string[] };
  'module:started': { id: string };
  'module:failed': { id: string; error: unknown };
  'nav:changed': { screen: string };
  'log:record': { level: string; scope: string; message: string };
};
