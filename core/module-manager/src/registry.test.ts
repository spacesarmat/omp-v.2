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

  it('allows re-registering a failed module as a new cycle', async () => {
    // SPEC-CORE-P1: `failed` is terminal within a session, and re-registration
    // starts a NEW cycle — so a failed id must be replaceable.
    const manager = makeManager();
    expect(manager.register({ manifest: validManifest() }).ok).toBe(true);
    const failed = await manager.initialize('org.omp.test.module');
    expect(failed.ok).toBe(false);
    expect(manager.getState('org.omp.test.module')).toBe('failed');

    const again = manager.register({ manifest: validManifest() });
    expect(again.ok).toBe(true);
    expect(manager.getState('org.omp.test.module')).toBe('validated');

    // The new cycle is fully usable.
    expect(manager.resolve().ok).toBe(true);
    expect((await manager.initialize('org.omp.test.module')).ok).toBe(true);
    expect(manager.getState('org.omp.test.module')).toBe('initialized');
  });

  it('rejects invalid dependency semver range at registration', () => {
    const manager = makeManager();
    const result = manager.register({
      manifest: {
        ...validManifest(),
        dependencies: [{ id: 'org.omp.other', version: 'not a range' }],
      },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('MANIFEST_INVALID');
      expect(result.error.details?.depId).toBe('org.omp.other');
      expect(result.error.details?.range).toBe('not a range');
    }
    expect(manager.getState('org.omp.test.module')).toBeUndefined();
  });

  it('does not mutate the caller options object afterwards', () => {
    const options: ModuleManagerOptions = {
      supportedApiVersions: [0],
      platform: 'windows',
    };
    const manager = new ModuleManager(options);
    options.platform = 'ios';
    options.supportedApiVersions.push(1);
    // Mutating the caller's object after construction must not change
    // behavior: the manager still works for windows/apiVersion 0.
    expect(manager.register({ manifest: validManifest() }).ok).toBe(true);
  });

  it('getManifest returns a defensive copy', () => {
    const manager = makeManager();
    manager.register({
      manifest: {
        ...validManifest(),
        dependencies: [{ id: 'org.omp.other', version: '^1.0.0' }],
      },
    });
    const manifest = manager.getManifest('org.omp.test.module');
    expect(manifest).toBeDefined();
    // Mutating the returned copy must not affect the registered manifest.
    manifest?.dependencies?.push({ id: 'org.omp.injected', version: '^9.9.9' });
    manifest?.platforms.push('ios');
    const again = manager.getManifest('org.omp.test.module');
    expect(again?.dependencies).toEqual([
      { id: 'org.omp.other', version: '^1.0.0' },
    ]);
    expect(again?.platforms).toEqual(['windows', 'macos']);
  });

  it('snapshots the manifest at registration (caller mutations do not affect the entry)', () => {
    // CodeRabbit review (Major): the entry must be a snapshot — a caller
    // that mutates or reuses its manifest object after register() must not
    // change an already-registered entry.
    const manager = makeManager();
    const manifestObj = validManifest();
    manager.register({ manifest: manifestObj });

    // Caller mutates the same object after registration.
    manifestObj.version = '9.9.9';
    manifestObj.displayName = 'mutated';
    manifestObj.platforms.push('ios');

    const stored = manager.getManifest('org.omp.test.module');
    expect(stored?.version).toBe('0.1.0');
    expect(stored?.displayName).toBeUndefined();
    expect(stored?.platforms).toEqual(['windows', 'macos']);

    // Reusing the mutated object for another module keeps entries independent.
    manifestObj.id = 'org.omp.other';
    expect(manager.register({ manifest: manifestObj }).ok).toBe(true);
    expect(manager.getManifest('org.omp.test.module')?.version).toBe('0.1.0');
    expect(manager.getManifest('org.omp.other')?.version).toBe('9.9.9');
  });

  it('preserves prototype callbacks from class-instance definitions', async () => {
    // CodeRabbit review round 3 (Major): object spread copies own enumerable
    // properties only. A class-instance definition's prototype methods must
    // survive registration, otherwise runPhase(undefined) reports a false
    // success for a callback that should throw.
    class FailingModule {
      readonly manifest = validManifest();
      init(): void {
        throw new Error('prototype init boom');
      }
    }
    const manager = makeManager();
    expect(manager.register(new FailingModule()).ok).toBe(true);
    expect(manager.resolve().ok).toBe(true);
    const result = await manager.initialize('org.omp.test.module');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INIT_FAILED');
    }
    expect(manager.getState('org.omp.test.module')).toBe('failed');
  });

  it('preserves the instance receiver for prototype callbacks', async () => {
    // CodeRabbit review round 4 (Major): capturing definition.init by
    // reference drops the instance receiver; a method that touches `this`
    // (including private fields) throws when runPhase calls it bare. The
    // stored callbacks must be bound to the definition instance.
    class CounterModule {
      #initCount = 0;
      readonly manifest = validManifest();
      init(): void {
        this.#initCount += 1;
      }
      getInitCount(): number {
        return this.#initCount;
      }
    }
    const instance = new CounterModule();
    const manager = makeManager();
    expect(manager.register(instance).ok).toBe(true);
    expect(manager.resolve().ok).toBe(true);
    const result = await manager.initialize('org.omp.test.module');
    expect(result.ok).toBe(true);
    expect(instance.getInitCount()).toBe(1);
  });
});
