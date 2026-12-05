import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/index.ts';
import { registerExtension, startExtensions } from '../src/index.ts';
import type { Extension } from '../src/index.ts';

// The extension registry is module level and shared by the tests in this file,
// so ids are unique per test and assertions only look at their own ids.

// Setup order is sequential over that shared registry, so a gated setup of one's
// own may need more than one turn of the loop before it is reached.
async function waitUntil(condition: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error('timed out waiting for ' + what);
}

for (const platform of ['tizen', 'webos'] as const) {
  const fails = platform === 'webos';
  test('restart waits for an old extension setup and dispose: ' + (fails ? 'failure' : 'success'), async () => {
    const app = createApp({ env: { userAgent: platform }, level: 'silent' });
    let finishSetup: (() => void) | undefined;
    let finishDispose: (() => void) | undefined;
    let setups = 0;
    let disposals = 0;
    let moduleStarts = 0;
    const id = 'restart-' + platform;
    registerExtension({
      manifest: { id, name: id, version: '0.0.0', platforms: [platform] },
      setup: () => {
        setups += 1;
        if (setups === 1) return new Promise<void>((resolve) => { finishSetup = resolve; });
      },
      dispose: () => {
        disposals += 1;
        if (disposals === 1) {
          return new Promise<void>((resolve, reject) => {
            finishDispose = () => fails ? reject(new Error('release failed')) : resolve();
          });
        }
      },
    });

    const module = {
      manifest: { id: 'restart-module', name: 'restart-module', version: '0.0.0', platforms: 'all' as const },
      start: () => { moduleStarts += 1; },
    };
    await app.start([module]);
    const settingUp = startExtensions(app);
    await waitUntil(() => finishSetup !== undefined, 'old setup to start');
    await app.stop();
    const restarted = app.start();
    // Attach a rejection handler immediately while the assertions exercise the gates.
    void restarted.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(moduleStarts, 1, 'restart must wait for setup to finish');

    finishSetup!();
    await settingUp;
    await waitUntil(() => finishDispose !== undefined, 'old dispose to start');
    assert.equal(moduleStarts, 1, 'restart must wait for disposal to finish');
    finishDispose!();

    if (fails) {
      await assert.rejects(restarted, /restart refused.*ext:restart-webos/);
      assert.equal(moduleStarts, 1);
      return;
    }
    await restarted;
    assert.equal(moduleStarts, 2);
    await startExtensions(app);
    assert.equal(disposals, 1, 'the new extension stays enrolled until stop');
    await app.stop();
    assert.equal(disposals, 2);
  });
}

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

test('a disposer assigned inside setup() is still run by app.stop', async () => {
  const app = createApp({});
  const calls: string[] = [];
  let timer: ReturnType<typeof setInterval> | null = null;
  const selfAssigning: Extension = {
    manifest: { id: 'self-ext', name: 'self-ext', version: '0.0.0' },
    setup: () => {
      calls.push('setup:self');
      // The extension only owns its release handle once setup() has run, so
      // core must read dispose inside the release task instead of snapshotting
      // it before setup(). The unref keeps a regression from hanging the run.
      const handle = setInterval(() => {}, 1000);
      (handle as { unref?: () => void }).unref?.();
      timer = handle;
      (selfAssigning as { dispose?: () => void }).dispose = () => {
        if (timer !== null) {
          clearInterval(timer);
          timer = null;
        }
        calls.push('dispose:self');
      };
    },
  };
  registerExtension(selfAssigning);

  const report = await startExtensions(app);
  assert.ok(report.started.indexOf('self-ext') >= 0, 'setup must have run');

  await app.start();
  await app.stop('self-assigned');

  // The timer setup() created is gone: its disposer was enrolled before
  // setup() ran, yet read at release time, when setup() had assigned it.
  assert.deepEqual(calls, ['setup:self', 'dispose:self']);
});

test('each start of a shared extension releases its own handle', async () => {
  const app = createApp({});
  const released: string[] = [];
  let handles = 0;
  // One shared object, re-setup by every startExtensions() call: setup()
  // assigns a fresh dispose for the handle this setup acquired. The release
  // task enrolled by the first setup must keep releasing the first handle -
  // reading dispose at release time would release the newest handle twice
  // and leak the first setup's.
  const shared: Extension = {
    manifest: { id: 'shared-ext', name: 'shared-ext', version: '0.0.0' },
    setup: () => {
      handles += 1;
      const handle = handles;
      shared.dispose = () => {
        released.push('handle-' + handle);
      };
    },
  };
  registerExtension(shared);

  await startExtensions(app);
  await startExtensions(app);
  assert.equal(handles, 2, 'both setups must have run');

  await app.start();
  await app.stop('shared-restart');

  // The drain runs enrollments in reverse order, so sort: each setup's own
  // handle is released exactly once. Extensions re-run by these calls (the
  // shared registry) may throw into this stop's outcome; the assertions stay
  // on this test's handles only.
  released.sort();
  assert.deepEqual(released, ['handle-1', 'handle-2']);
});

test('an extension without a disposer releases as a clean no-op', async () => {
  const app = createApp({});
  const payloads: string[][] = [];
  const quiet: Extension = {
    manifest: { id: 'quiet-ext', name: 'quiet-ext', version: '0.0.0' },
    setup: () => {},
  };
  registerExtension(quiet);

  const report = await startExtensions(app);
  assert.ok(report.started.indexOf('quiet-ext') >= 0, 'setup must have run');

  const off = app.events.on('app:stopped', (payload) => {
    payloads.push(payload.failed);
  });
  await app.start();
  await app.stop('quiet-release');
  off();

  // Enrollment is unconditional now, so a missing disposer must complete the
  // task without action instead of turning into a failed release.
  assert.equal(payloads.length, 1);
  assert.ok(payloads[0].indexOf('ext:quiet-ext') < 0, 'a missing disposer is not a failure');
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

test('a failed extension release survives an empty second stop', async () => {
  const app = createApp({});
  const disposals: string[] = [];
  registerExtension({
    manifest: { id: 'survivor-ext', name: 'survivor-ext', version: '0.0.0' },
    setup: () => {},
    dispose: () => {
      disposals.push('survivor-ext');
      throw new Error('release failed');
    },
  });

  await startExtensions(app);
  await app.start();

  // stop, start and stop again while the first stop is still queued, exactly as
  // reported. The queued start is refused, and the second stop has neither
  // modules nor tasks left: it must not erase what the first one recorded.
  const first = app.stop('cycle-1');
  const refused = app.start();
  const second = app.stop('cycle-2');

  await first;
  await assert.rejects(refused, /\[omp:app\] restart refused/);
  await second;

  assert.deepEqual(disposals, ['survivor-ext']);
  await assert.rejects(app.start(), /\[omp:app\] restart refused/);
});

test('a disposer registered while stop() is in flight joins that shutdown', async () => {
  const app = createApp({});
  const disposals: string[] = [];
  const payloads: string[][] = [];
  let finishSetup: (() => void) | null = null;
  let releaseModuleStop: (() => void) | null = null;

  const gate = {
    manifest: { id: 'gated', name: 'gated', version: '0.0.0', platforms: 'all' as const },
    start: () => {},
    stop: () =>
      new Promise<void>((resolve) => {
        releaseModuleStop = resolve;
      }),
  };
  let slowSetupOpened = false;
  registerExtension({
    manifest: { id: 'slow-ext', name: 'slow-ext', version: '0.0.0' },
    setup: () => {
      // The registry is shared by the tests in this file, so this extension is
      // set up again by a later test: only the first one is gated.
      if (slowSetupOpened) return undefined;
      return new Promise<void>((resolve) => {
        finishSetup = resolve;
      });
    },
    dispose: () => {
      disposals.push('slow-ext');
      throw new Error('late release failed');
    },
  });

  app.events.on('app:stopped', (payload) => {
    payloads.push(payload.failed);
  });

  await app.start([gate]);
  const settingUp = startExtensions(app); // setup() is pending here
  const stopping = app.stop('tv-closed'); // shutdown starts during that setup

  await waitUntil(() => finishSetup !== null && releaseModuleStop !== null, 'both gates to open');
  if (finishSetup === null) throw new Error('setup never started');
  if (releaseModuleStop === null) throw new Error('module stop never started');
  // setup() finishes after stop() began and while its release pass waits.
  slowSetupOpened = true;
  finishSetup();
  await settingUp;
  releaseModuleStop();

  await stopping;
  assert.deepEqual(disposals, ['slow-ext']);
  // The release happened inside this shutdown and its failure is part of what
  // this shutdown reports, not something a later stop() would have to invent.
  assert.equal(payloads.length, 1);
  assert.ok(payloads[0].indexOf('ext:slow-ext') >= 0);
});

test('a disposer registered after the release pass still runs exactly once', async () => {
  const app = createApp({});
  const disposals: string[] = [];
  let finishSetup: (() => void) | null = null;
  let lateSetupOpened = false;
  registerExtension({
    manifest: { id: 'late-ext', name: 'late-ext', version: '0.0.0' },
    setup: () => {
      // The registry is shared by the tests in this file, so this extension
      // is set up again by a later test: only the first one is gated, like
      // slow-ext above - an unguarded gated setup would hang that test.
      if (lateSetupOpened) return undefined;
      lateSetupOpened = true;
      return new Promise<void>((resolve) => {
        finishSetup = resolve;
      });
    },
    dispose: () => {
      disposals.push('late-ext');
    },
  });

  const settingUp = startExtensions(app);
  await waitUntil(() => finishSetup !== null, 'late-ext setup to start');
  if (finishSetup === null) throw new Error('setup never started');

  // The pass is over before setup() resolves, and no later stop() is obliged to
  // drain it, so core releases on arrival instead of parking the task forever.
  await app.stop('before-setup-finished');
  finishSetup();
  await settingUp;

  // A stop() waits for a release that started outside its own pass: by the
  // time it resolves, the deferred disposal has run - exactly once, and no
  // later stop repeats it.
  await app.stop('wait-for-late-release');
  assert.deepEqual(disposals, ['late-ext']);
  await app.stop('again');
  assert.deepEqual(disposals, ['late-ext']);
});

test('a dispose read that throws after a successful setup is reported by app.stop', async () => {
  const app = createApp({});
  const calls: string[] = [];
  const hostileGetter: Extension = {
    manifest: { id: 'hostile-getter-ext', name: 'hostile-getter-ext', version: '0.0.0' },
    setup: () => {
      calls.push('setup:hostile-getter');
    },
    get dispose(): () => void {
      // Reading the disposer must not silently drop the enrollment: setup()
      // succeeded and may own resources, so the read error has to surface
      // through the shutdown task instead of vanishing with the task.
      throw new Error('dispose read failed');
    },
  };
  registerExtension(hostileGetter);

  const payloads: string[][] = [];
  const off = app.events.on('app:stopped', (payload) => {
    payloads.push(payload.failed);
  });

  const report = await startExtensions(app);
  // The shared registry re-runs every earlier test's extensions too, so this
  // test's assertions stay on its own ids only.
  assert.ok(report.started.indexOf('hostile-getter-ext') >= 0, 'setup must have run');

  await app.start();
  await app.stop('test');
  off();

  assert.deepEqual(calls, ['setup:hostile-getter']);
  assert.equal(payloads.length, 1);
  // The read error joins the stop's outcome like any other failed release:
  // dropping the enrollment instead would leak the setup's resources unseen.
  assert.ok(
    payloads[0].indexOf('ext:hostile-getter-ext') >= 0,
    'the dispose read error must join the stop outcome',
  );
  await assert.rejects(app.start(), /\[omp:app\] restart refused/);
});
