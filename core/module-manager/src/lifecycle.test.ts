import { describe, expect, it } from 'vitest';
import { ErrorRecorder, NOOP_LOGGER } from '@omp/diagnostics';
import type { ModuleManifest } from '@omp/module-contracts';
import { ModuleManager } from './registry.js';
import type { ModuleDefinition, ModuleManagerOptions } from './types.js';

const baseOptions: ModuleManagerOptions = {
  supportedApiVersions: [0],
  platform: 'windows',
  logger: NOOP_LOGGER,
};

function manifest(id: string): ModuleManifest {
  return {
    id,
    version: '1.0.0',
    apiVersion: 0,
    platforms: ['windows'],
    entryPoint: './dist/index.js',
  };
}

type Hooks = Omit<ModuleDefinition, 'manifest'>;

function definition(id: string, hooks?: Hooks): ModuleDefinition {
  return { manifest: manifest(id), ...hooks };
}

function makeManager(
  overrides?: Partial<ModuleManagerOptions>,
): ModuleManager {
  return new ModuleManager({ ...baseOptions, ...overrides });
}

async function registerAndResolve(
  manager: ModuleManager,
  id: string,
  hooks?: Hooks,
): Promise<void> {
  expect(manager.register(definition(id, hooks)).ok).toBe(true);
  expect(manager.resolve().ok).toBe(true);
}

describe('ModuleManager lifecycle', () => {
  it('initialize moves resolved module to initialized', async () => {
    const manager = makeManager();
    const calls: string[] = [];
    await registerAndResolve(manager, 'org.omp.a', {
      init: (ctx) => {
        calls.push(ctx.moduleId);
      },
    });
    const result = await manager.initialize('org.omp.a');
    expect(result.ok).toBe(true);
    expect(manager.getState('org.omp.a')).toBe('initialized');
    expect(calls).toEqual(['org.omp.a']);
  });

  it('initialize without callback still succeeds', async () => {
    const manager = makeManager();
    await registerAndResolve(manager, 'org.omp.a');
    expect((await manager.initialize('org.omp.a')).ok).toBe(true);
    expect(manager.getState('org.omp.a')).toBe('initialized');
  });

  it('start moves initialized to active, stop moves active to disabled', async () => {
    const manager = makeManager();
    await registerAndResolve(manager, 'org.omp.a');
    await manager.initialize('org.omp.a');
    expect((await manager.start('org.omp.a')).ok).toBe(true);
    expect(manager.getState('org.omp.a')).toBe('active');
    expect((await manager.stop('org.omp.a')).ok).toBe(true);
    expect(manager.getState('org.omp.a')).toBe('disabled');
  });

  it('stop on disabled module is idempotent no-op', async () => {
    const manager = makeManager();
    let stopCalls = 0;
    await registerAndResolve(manager, 'org.omp.a', {
      stop: () => {
        stopCalls += 1;
      },
    });
    await manager.initialize('org.omp.a');
    await manager.start('org.omp.a');
    expect((await manager.stop('org.omp.a')).ok).toBe(true);
    expect((await manager.stop('org.omp.a')).ok).toBe(true);
    expect(stopCalls).toBe(1);
    expect(manager.getState('org.omp.a')).toBe('disabled');
  });

  it('unknown module returns UNKNOWN_MODULE', async () => {
    const manager = makeManager();
    for (const phase of ['initialize', 'start', 'stop'] as const) {
      const result = await manager[phase]('org.omp.absent');
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('UNKNOWN_MODULE');
      }
    }
  });

  it('invalid transition returns INVALID_TRANSITION', async () => {
    const manager = makeManager();
    expect(manager.register(definition('org.omp.a')).ok).toBe(true);
    const result = await manager.initialize('org.omp.a');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INVALID_TRANSITION');
      expect(result.error.details?.from).toBe('validated');
      expect(result.error.details?.to).toBe('initialized');
    }
    // Plan rule: ANY lifecycle failure sets state `failed` (except the
    // idempotent-stop no-op), so an invalid call fails the module too.
    expect(manager.getState('org.omp.a')).toBe('failed');
  });

  it('timeout moves module to failed', async () => {
    const manager = makeManager({ timeouts: { initializeMs: 20 } });
    await registerAndResolve(manager, 'org.omp.a', {
      init: () => new Promise<void>(() => {}),
    });
    const result = await manager.initialize('org.omp.a');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('TIMEOUT');
      expect(result.error.details?.phase).toBe('initialize');
    }
    expect(manager.getState('org.omp.a')).toBe('failed');
  });

  it('failing init records error and fails module', async () => {
    const recorder = new ErrorRecorder();
    const manager = makeManager({ errorRecorder: recorder });
    await registerAndResolve(manager, 'org.omp.a', {
      init: () => {
        throw new Error('boom');
      },
    });
    const result = await manager.initialize('org.omp.a');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INIT_FAILED');
      expect(result.error.details?.message).toBe('boom');
    }
    expect(recorder.items.length).toBe(1);
    expect(manager.getState('org.omp.a')).toBe('failed');
  });

  it('async handlers are awaited', async () => {
    const manager = makeManager();
    let finished = false;
    await registerAndResolve(manager, 'org.omp.a', {
      init: async () => {
        await new Promise((resolve) => {
          setTimeout(resolve, 5);
        });
        finished = true;
      },
    });
    await manager.initialize('org.omp.a');
    expect(finished).toBe(true);
    expect(manager.getState('org.omp.a')).toBe('initialized');
  });

  it('rejects concurrent lifecycle calls without corrupting state', async () => {
    const manager = makeManager();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await registerAndResolve(manager, 'org.omp.a', {
      init: async () => {
        await gate;
      },
    });

    const first = manager.initialize('org.omp.a');
    // While init is in flight, further lifecycle calls must be rejected
    // WITHOUT touching the state owned by the in-flight phase.
    const second = await manager.initialize('org.omp.a');
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error.code).toBe('INVALID_TRANSITION');
      expect(second.error.details?.concurrent).toBe(true);
    }
    const startDuringInit = await manager.start('org.omp.a');
    expect(startDuringInit.ok).toBe(false);
    expect(manager.getState('org.omp.a')).toBe('resolved');

    if (release !== undefined) release();
    expect((await first).ok).toBe(true);
    expect(manager.getState('org.omp.a')).toBe('initialized');
  });

  it('treats explicitly undefined timeouts as absent (defaults apply)', async () => {
    // `{ initializeMs: undefined }` must not override the 5000ms default:
    // setTimeout(resolve, undefined) would fire immediately and produce a
    // spurious TIMEOUT.
    const manager = makeManager({ timeouts: { initializeMs: undefined } });
    await registerAndResolve(manager, 'org.omp.a', {
      init: async () => {
        await new Promise((resolve) => {
          setTimeout(resolve, 5);
        });
      },
    });
    expect((await manager.initialize('org.omp.a')).ok).toBe(true);
    expect(manager.getState('org.omp.a')).toBe('initialized');
  });
});