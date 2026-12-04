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

test('a rejected older start must not clobber a newer transition running flag', async () => {
  const app = createApp({});
  const first = app.start([tracked([], 'mod1')]);
  const stopped1 = app.stop();
  await Promise.all([first, stopped1]);

  // mod1 is registered already, so this queued start rejects (duplicate id).
  // stop and a fresh start run before the rejection propagates; when the
  // rejection lands, its handler belongs to an older transition and must
  // leave the newer cycle's running flag alone.
  const bad = app.start([tracked([], 'mod1')]);
  const stopped2 = app.stop();
  const fresh = app.start([tracked([], 'B')]);

  await Promise.all([
    bad.then(
      () => undefined,
      () => undefined,
    ),
    stopped2,
    fresh,
  ]);
  assert.equal(app.isRunning(), true);
});
