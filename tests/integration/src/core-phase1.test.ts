import { describe, expect, it } from 'vitest';
import { ErrorRecorder, NOOP_LOGGER } from '@omp/diagnostics';
import type { ModuleManifest } from '@omp/module-contracts';
import { ModuleManager } from '@omp/module-manager';
import { EventBus } from '@omp/event-bus';
import type { EventEnvelope } from '@omp/event-contracts';

function manifest(
  id: string,
  dependencies?: { id: string; version: string }[],
): ModuleManifest {
  return {
    id,
    version: '1.0.0',
    apiVersion: 0,
    platforms: ['web'],
    entryPoint: './dist/index.js',
    ...(dependencies !== undefined ? { dependencies } : {}),
  };
}

describe('Phase 1 integration smoke', () => {
  it('register -> resolve -> initialize -> start -> publish -> stop', async () => {
    const recorder = new ErrorRecorder();
    const calls: string[] = [];

    const manager = new ModuleManager({
      supportedApiVersions: [0],
      platform: 'web',
      logger: NOOP_LOGGER,
      errorRecorder: recorder,
    });

    const hooks = (id: string) => ({
      init: () => {
        calls.push(`init:${id}`);
      },
      start: () => {
        calls.push(`start:${id}`);
      },
      stop: () => {
        calls.push(`stop:${id}`);
      },
    });

    const registeredA = manager.register({
      manifest: manifest('org.omp.test.a'),
      ...hooks('org.omp.test.a'),
    });
    expect(registeredA.ok).toBe(true);

    const registeredB = manager.register({
      manifest: manifest('org.omp.test.b', [
        { id: 'org.omp.test.a', version: '^1.0.0' },
      ]),
      ...hooks('org.omp.test.b'),
    });
    expect(registeredB.ok).toBe(true);

    const resolved = manager.resolve();
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.value).toBe(2);
    }

    expect((await manager.initialize('org.omp.test.a')).ok).toBe(true);
    expect((await manager.initialize('org.omp.test.b')).ok).toBe(true);
    expect((await manager.start('org.omp.test.a')).ok).toBe(true);
    expect((await manager.start('org.omp.test.b')).ok).toBe(true);
    expect(calls).toEqual([
      'init:org.omp.test.a',
      'init:org.omp.test.b',
      'start:org.omp.test.a',
      'start:org.omp.test.b',
    ]);

    const events: EventEnvelope[] = [];
    const bus = new EventBus({
      logger: NOOP_LOGGER,
      errorRecorder: recorder,
    });
    bus.subscribe('org.omp.test.a.event', (event) => {
      events.push(event);
    });
    const published = bus.publish({
      type: 'org.omp.test.a.event',
      schemaVersion: 1,
      source: 'org.omp.test.a',
      timestamp: '2026-12-08T00:00:00Z',
    });
    expect(published.ok).toBe(true);
    if (published.ok) {
      expect(published.delivered).toBe(1);
    }
    expect(events).toHaveLength(1);

    expect((await manager.stop('org.omp.test.b')).ok).toBe(true);
    expect((await manager.stop('org.omp.test.a')).ok).toBe(true);
    // Second stop of `a` is an idempotent no-op: the callback ran once.
    expect((await manager.stop('org.omp.test.a')).ok).toBe(true);
    expect(manager.getState('org.omp.test.a')).toBe('disabled');
    expect(manager.getState('org.omp.test.b')).toBe('disabled');
    expect(calls.filter((c) => c === 'stop:org.omp.test.a')).toHaveLength(1);
    expect(calls.filter((c) => c === 'stop:org.omp.test.b')).toHaveLength(1);

    // The happy path must not record a single error.
    expect(recorder.items).toHaveLength(0);
  });
});