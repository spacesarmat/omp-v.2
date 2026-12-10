// Build version module (splash TZ section 3, plan Task 1.4).
//
// Single source of the version: the vite define __OMP_APP_VERSION__,
// injected at build time from apps/client/package.json "version"
// (vite.config.ts). Components must not hardcode version literals
// (TZ section 3: the displayed value must reflect the actual build
// version).

declare const __OMP_APP_VERSION__: string;

export function formatVersion(raw: string): string {
  return 'v' + raw;
}

// The define is replaced at compile time in every bundled module; vitest
// loads the same vite config, so the identifier is also defined under the
// test runner. The typeof guard keeps module evaluation safe in any
// environment without the define (it never fires in the app build; the
// fallback is never displayed).
export const APP_VERSION: string = formatVersion(
  typeof __OMP_APP_VERSION__ === 'string' ? __OMP_APP_VERSION__ : '0.0.0',
);
