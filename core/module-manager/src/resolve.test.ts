import { describe, expect, it } from 'vitest';
import type { ModuleManifest } from '@omp/module-contracts';
import { ModuleManager } from './registry.js';
import type { ModuleManagerOptions } from './types.js';

const baseOptions: ModuleManagerOptions = {
  supportedApiVersions: [0],
  platform: 'windows',
};

function manifest(
  id: string,
  version = '1.0.0',
  dependencies?: { id: string; version: string }[],
): ModuleManifest {
  return {
    id,
    version,
    apiVersion: 0,
    platforms: ['windows'],
    entryPoint: './dist/index.js',
    ...(dependencies !== undefined ? { dependencies } : {}),
  };
}

function makeManager(
  overrides?: Partial<ModuleManagerOptions>,
): ModuleManager {
  return new ModuleManager({ ...baseOptions, ...overrides });
}

describe('ModuleManager.resolve', () => {
  it('resolves independent modules', () => {
    const manager = makeManager();
    manager.register({ manifest: manifest('org.omp.a') });
    manager.register({ manifest: manifest('org.omp.b') });
    const result = manager.resolve();
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toBe(2);
    }
    expect(manager.getState('org.omp.a')).toBe('resolved');
    expect(manager.getState('org.omp.b')).toBe('resolved');
  });

  it('resolves ordered dependencies', () => {
    const manager = makeManager();
    manager.register({
      manifest: manifest('org.omp.a', '1.2.3'),
    });
    manager.register({
      manifest: manifest('org.omp.b', '0.5.0', [
        { id: 'org.omp.a', version: '^1.0.0' },
      ]),
    });
    const result = manager.resolve();
    expect(result.ok).toBe(true);
    expect(manager.getState('org.omp.a')).toBe('resolved');
    expect(manager.getState('org.omp.b')).toBe('resolved');
  });

  it('detects cycle and lists all members', () => {
    const manager = makeManager();
    manager.register({
      manifest: manifest('org.omp.a', '1.0.0', [
        { id: 'org.omp.b', version: '^1.0.0' },
      ]),
    });
    manager.register({
      manifest: manifest('org.omp.b', '1.0.0', [
        { id: 'org.omp.c', version: '^1.0.0' },
      ]),
    });
    manager.register({
      manifest: manifest('org.omp.c', '1.0.0', [
        { id: 'org.omp.a', version: '^1.0.0' },
      ]),
    });
    const result = manager.resolve();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('CYCLE_DETECTED');
      expect(result.error.details?.cycle).toEqual([
        'org.omp.a',
        'org.omp.b',
        'org.omp.c',
      ]);
    }
    expect(manager.getState('org.omp.a')).toBe('failed');
    expect(manager.getState('org.omp.b')).toBe('failed');
    expect(manager.getState('org.omp.c')).toBe('failed');
  });

  it('reports missing dependency', () => {
    const manager = makeManager();
    manager.register({
      manifest: manifest('org.omp.a', '1.0.0', [
        { id: 'org.omp.absent', version: '^1.0.0' },
      ]),
    });
    const result = manager.resolve();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('DEP_NOT_FOUND');
      expect(result.error.details?.depId).toBe('org.omp.absent');
    }
    expect(manager.getState('org.omp.a')).toBe('blocked');
  });

  it('reports version mismatch', () => {
    const manager = makeManager();
    manager.register({
      manifest: manifest('org.omp.a', '1.0.0', [
        { id: 'org.omp.b', version: '^2.0.0' },
      ]),
    });
    manager.register({ manifest: manifest('org.omp.b', '1.0.0') });
    const result = manager.resolve();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('DEP_VERSION_MISMATCH');
      expect(result.error.details?.depId).toBe('org.omp.b');
      expect(result.error.details?.range).toBe('^2.0.0');
      expect(result.error.details?.resolvedVersion).toBe('1.0.0');
    }
    expect(manager.getState('org.omp.a')).toBe('failed');
    expect(manager.getState('org.omp.b')).toBe('resolved');
  });

  it('is re-entrant', () => {
    const manager = makeManager();
    manager.register({ manifest: manifest('org.omp.a') });
    manager.register({ manifest: manifest('org.omp.b') });
    expect(manager.resolve().ok).toBe(true);
    expect(manager.resolve().ok).toBe(true);
    expect(manager.getState('org.omp.a')).toBe('resolved');
    expect(manager.getState('org.omp.b')).toBe('resolved');
  });

  it('keeps acyclic dependents of a cycle blocked, not failed', () => {
    // CodeRabbit review (Minor): A <-> B form a cycle; C depends on A but
    // is not part of the cycle. Only actual cycle members may be reported
    // as cycles and marked failed; C must stay blocked so a later resolve()
    // (after the cycle is corrected) can reprocess it.
    const manager = makeManager();
    manager.register({
      manifest: manifest('org.omp.a', '1.0.0', [
        { id: 'org.omp.b', version: '^1.0.0' },
      ]),
    });
    manager.register({
      manifest: manifest('org.omp.b', '1.0.0', [
        { id: 'org.omp.a', version: '^1.0.0' },
      ]),
    });
    manager.register({
      manifest: manifest('org.omp.c', '1.0.0', [
        { id: 'org.omp.a', version: '^1.0.0' },
      ]),
    });
    const result = manager.resolve();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('CYCLE_DETECTED');
      expect(result.error.details?.cycle).toEqual(['org.omp.a', 'org.omp.b']);
    }
    expect(manager.getState('org.omp.a')).toBe('failed');
    expect(manager.getState('org.omp.b')).toBe('failed');
    expect(manager.getState('org.omp.c')).toBe('blocked');

    // CodeRabbit review round 3 (Major): a second, unrepaired resolve()
    // must keep C blocked instead of promoting it onto the failed A.
    const second = manager.resolve();
    expect(second.ok).toBe(true);
    expect(manager.getState('org.omp.c')).toBe('blocked');
    expect(manager.getState('org.omp.a')).toBe('failed');
    expect(manager.getState('org.omp.b')).toBe('failed');
  });

  it('resolves dependents after the cycle is corrected', () => {
    // CodeRabbit review round 3 (follow-up): retry AFTER correcting the
    // cycle must promote the previously blocked dependent to resolved.
    const manager = makeManager();
    manager.register({
      manifest: manifest('org.omp.a', '1.0.0', [
        { id: 'org.omp.b', version: '^1.0.0' },
      ]),
    });
    manager.register({
      manifest: manifest('org.omp.b', '1.0.0', [
        { id: 'org.omp.a', version: '^1.0.0' },
      ]),
    });
    manager.register({
      manifest: manifest('org.omp.c', '1.0.0', [
        { id: 'org.omp.a', version: '^1.0.0' },
      ]),
    });
    expect(manager.resolve().ok).toBe(false);

    // Correct the cycle: A depends on nothing, B depends on A.
    expect(manager.register({ manifest: manifest('org.omp.a', '1.0.0') }).ok).toBe(true);
    expect(
      manager.register({
        manifest: manifest('org.omp.b', '1.0.0', [
          { id: 'org.omp.a', version: '^1.0.0' },
        ]),
      }).ok,
    ).toBe(true);

    const retry = manager.resolve();
    expect(retry.ok).toBe(true);
    expect(manager.getState('org.omp.a')).toBe('resolved');
    expect(manager.getState('org.omp.b')).toBe('resolved');
    expect(manager.getState('org.omp.c')).toBe('resolved');
  });

  it('reports version mismatch against a failed dependency', () => {
    // CodeRabbit review round 4 (Minor): the effective-state guard must not
    // skip the version check. A failed dependency whose version does not
    // satisfy the requested range still owes a DEP_VERSION_MISMATCH error.
    const manager = makeManager();
    manager.register({
      manifest: manifest('org.omp.a', '1.0.0', [
        { id: 'org.omp.b', version: '^1.0.0' },
      ]),
    });
    manager.register({
      manifest: manifest('org.omp.b', '1.0.0', [
        { id: 'org.omp.a', version: '^1.0.0' },
      ]),
    });
    manager.register({
      manifest: manifest('org.omp.c', '1.0.0', [
        { id: 'org.omp.a', version: '^2.0.0' },
      ]),
    });
    expect(manager.resolve().ok).toBe(false); // cycle fails A and B

    const retry = manager.resolve();
    expect(retry.ok).toBe(false);
    if (!retry.ok) {
      expect(retry.error.code).toBe('DEP_VERSION_MISMATCH');
    }
    expect(manager.getState('org.omp.c')).toBe('failed');
  });
});