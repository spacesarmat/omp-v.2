import { describe, expect, it } from 'vitest';
import type { ModuleManifest } from '@omp/module-contracts';
import { ModuleManager } from './registry.js';
import type { ModuleManagerOptions } from './types.js';

const baseOptions: ModuleManagerOptions = {
  supportedApiVersions: [0],
  platform: 'windows',
};

function validManifest(id = 'org.omp.test.module'): ModuleManifest {
  return {
    id,
    version: '0.1.0',
    apiVersion: 0,
    platforms: ['windows', 'macos'],
    entryPoint: './dist/index.js',
  };
}

function makeManager(
  overrides?: Partial<ModuleManagerOptions>,
): ModuleManager {
  return new ModuleManager({ ...baseOptions, ...overrides });
}

describe('ModuleManager.register', () => {
  it('registers a valid manifest and sets state validated', () => {
    const manager = makeManager();
    const result = manager.register({ manifest: validManifest() });
    expect(result.ok).toBe(true);
    expect(manager.getState('org.omp.test.module')).toBe('validated');
  });

  it('rejects invalid manifest with MANIFEST_INVALID and creates no entry', () => {
    const manager = makeManager();
    const bad = { ...validManifest(), id: 'bad' };
    const result = manager.register({ manifest: bad });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('MANIFEST_INVALID');
    }
    expect(manager.getState('bad')).toBeUndefined();
  });

  it('rejects duplicate id with DUPLICATE_ID and keeps the first entry', () => {
    const manager = makeManager();
    expect(manager.register({ manifest: validManifest() }).ok).toBe(true);
    const result = manager.register({ manifest: validManifest() });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('DUPLICATE_ID');
    }
    expect(manager.getState('org.omp.test.module')).toBe('validated');
  });

  it('rejects platform mismatch with PLATFORM_INCOMPATIBLE and creates no entry', () => {
    const manager = makeManager({ platform: 'ios' });
    const result = manager.register({ manifest: validManifest() });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('PLATFORM_INCOMPATIBLE');
    }
    expect(manager.getState('org.omp.test.module')).toBeUndefined();
  });

  it('rejects unsupported apiVersion with API_INCOMPATIBLE and creates no entry', () => {
    const manager = makeManager({ supportedApiVersions: [0] });
    const manifest = { ...validManifest(), apiVersion: 1 };
    const result = manager.register({ manifest });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('API_INCOMPATIBLE');
    }
    expect(manager.getState('org.omp.test.module')).toBeUndefined();
  });

  it('getState returns undefined for unknown module', () => {
    const manager = makeManager();
    expect(manager.getState('org.omp.absent')).toBeUndefined();
  });

  it('list returns registered ids in registration order', () => {
    const manager = makeManager();
    manager.register({ manifest: validManifest('org.omp.first') });
    manager.register({ manifest: validManifest('org.omp.second') });
    expect(manager.list()).toEqual(['org.omp.first', 'org.omp.second']);
  });
});
