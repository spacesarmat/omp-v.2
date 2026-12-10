// Unit tests for the build version module (plan Task 1.6).

import { describe, it, expect } from 'vitest';
import { formatVersion, APP_VERSION } from './version';

describe('formatVersion', () => {
  it("prefixes the raw semver with 'v'", () => {
    expect(formatVersion('1.0.0')).toBe('v1.0.0');
  });

  it('returns the "v" + semver format (splash TZ section 3)', () => {
    expect(formatVersion('2.3.4')).toMatch(/^v\d+\.\d+\.\d+$/);
  });
});

describe('APP_VERSION', () => {
  it('is formatted as "v" + semver from the build define', () => {
    // Acceptance criterion 7: the displayed value must reflect the
    // actual build version. The define is injected from
    // apps/client/package.json at build time (vite.config.ts); under
    // vitest the same vite config applies, so the identifier resolves.
    expect(APP_VERSION).toMatch(/^v\d+\.\d+\.\d+$/);
  });
});