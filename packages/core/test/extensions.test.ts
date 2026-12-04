import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/index.ts';
import { registerExtension, startExtensions } from '../src/index.ts';
import type { Extension } from '../src/index.ts';

// The extension registry is module level and shared by the tests in this file,
// so ids are unique per test and assertions only look at their own ids.

test('extension dispose runs inside app.stop and its failure joins app:stopped', async () => {
  const app = createApp({});
  const calls: string[] = [];
  const leaky: Extension = {
    manifest: { id: 'leaky-ext', name: 'leaky-ext', version: '0.0.0' },
    setup: () => {
      calls.push('setup:leaky');
    },
    dispose: () => {
      calls.push('dispose:leaky');
      throw new Error('release failed');
    },
  };
  registerExtension(leaky);

  const payloads: string[][] = [];
  const off = app.events.on('app:stopped', (payload) => {
    payloads.push(payload.failed);
  });

  const report = await startExtensions(app);
  assert.deepEqual(report.started, ['leaky-ext']);

  await app.start();
  await app.stop('test');
  off();

  // The release is core's to run: an extension that acquired resources in
  // setup() can no longer stay outside the shutdown result.
  assert.deepEqual(calls, ['setup:leaky', 'dispose:leaky']);
  assert.equal(payloads.length, 1);
  assert.deepEqual(payloads[0], ['ext:leaky-ext']);
  // The incomplete outcome also blocks a silent restart, as for modules.
  await assert.rejects(app.start(), /\[omp:app\] restart refused/);
});

test('an extension whose setup failed never gets a release task', async () => {
  const app = createApp({});
  const calls: string[] = [];
  const broken: Extension = {
    manifest: { id: 'broken-ext', name: 'broken-ext', version: '0.0.0' },
    setup: () => {
      throw new Error('setup failed');
    },
    dispose: () => {
      calls.push('dispose:broken');
    },
  };
  registerExtension(broken);

  const report = await startExtensions(app);
  const startedIds = report.started;
  assert.ok(startedIds.indexOf('broken-ext') < 0);
  assert.ok(
    report.failed.some((entry) => entry.id === 'broken-ext'),
    'setup failure must be reported',
  );

  await app.start();
  await app.stop();
  // Nothing was acquired, so nothing may be released.
  assert.ok(calls.indexOf('dispose:broken') < 0);
});
