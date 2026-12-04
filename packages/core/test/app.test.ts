import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/index.ts';
import type { AppModule } from '../src/index.ts';

function tracked(log: string[], id: string): AppModule {
  return {
    manifest: { id, name: id, version: '0.0.0', platforms: 'all' },
    start: () => {
      log.push('start:' + id);
    },
    stop: () => {
      log.push('stop:' + id);
    },
  };
}

test('registration is queued: a module from start([B]) cannot bypass earlier cleanup', async () => {
  const app = createApp({});
  const log: string[] = [];

  const first = app.start([tracked(log, 'A')]);
  const stopped = app.stop();
  const second = app.start([tracked(log, 'B')]);
  const stopped2 = app.stop();

  await Promise.all([first, stopped, second, stopped2]);
  // Invariant: start([B]) must not begin before the pending cleanup of the
  // first cycle ran, and B (started in cycle 2 along with A, which restarts
  // by design) must be cleaned up by the stop that follows it.
  assert.deepEqual(log, ['start:A', 'stop:A', 'start:A', 'start:B', 'stop:B', 'stop:A']);
});
