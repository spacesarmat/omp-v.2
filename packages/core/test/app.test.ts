import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/index.ts';
import type { AppModule } from '../src/index.ts';

function tracked(
  log: string[],
  id: string,
  requires?: string[],
  platforms?: AppModule['manifest']['platforms'],
): AppModule {
  return {
    manifest: {
      id,
      name: id,
      version: '0.0.0',
      platforms: platforms === undefined ? 'all' : platforms,
      requires,
    },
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

test('a second stop waits for the pending cleanup of the first', async () => {
  const app = createApp({});
  let cleanupDone = false;
  const slow: AppModule = {
    manifest: { id: 'slow', name: 'slow', version: '0.0.0', platforms: 'all' },
    start: () => {},
    stop: () =>
      new Promise<void>((resolve) => {
        setTimeout(() => {
          cleanupDone = true;
          resolve();
        }, 20);
      }),
  };

  await app.start([slow]);
  const firstStop = app.stop();
  const secondStop = app.stop(); // joins the pending chain

  // Await the joined stop on its own: if the join guard regressed to an
  // early Promise.resolve(), cleanupDone is still false here and this test
  // fails - awaiting both stops together would mask that regression.
  await secondStop;
  assert.equal(cleanupDone, true);
  await firstStop;
});

test('app:stopped reports modules whose cleanup failed', async () => {
  const app = createApp({});
  const stubborn: AppModule = {
    manifest: { id: 'stubborn', name: 'stubborn', version: '0.0.0', platforms: 'all' },
    start: () => {},
    stop: () => {
      throw new Error('resource leak');
    },
  };

  const payloads: { reason: string; failed: string[] }[] = [];
  const off = app.events.on('app:stopped', (payload) => {
    payloads.push(payload);
  });

  await app.start([stubborn]);
  await app.stop('test');
  off();

  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].reason, 'test');
  assert.deepEqual(payloads[0].failed, ['stubborn']);
});

test('a stop that left modules unreleased blocks restart on the same app', async () => {
  const app = createApp({});
  const stubborn: AppModule = {
    manifest: { id: 'stubborn', name: 'stubborn', version: '0.0.0', platforms: 'all' },
    start: () => {},
    stop: () => {
      throw new Error('resource leak');
    },
  };

  await app.start([stubborn]);
  await app.stop('test');

  // The failed release outlives the resolved stop: a second start must not
  // silently re-arm a module that still owns its resources.
  await assert.rejects(app.start(), /\[omp:app\] restart refused/);
  assert.equal(app.isRunning(), false);

  // Recovery is a new instance, and a clean cycle keeps restart working: the
  // guard is about the recorded outcome, not about stopping twice.
  const tidy = createApp({});
  await tidy.start([tracked([], 'A')]);
  await tidy.stop();
  await tidy.start([tracked([], 'B')]);
  assert.equal(tidy.isRunning(), true);
});

test('a queued restart stays refused even if the log sink edits the failure list', async () => {
  const logged: string[][] = [];
  const app = createApp({
    sink(record) {
      const data = record.data as { modules?: string[] } | undefined;
      if (record.level !== 'error' || !data?.modules) return;
      logged.push(data.modules.slice());
      data.modules.length = 0;
    },
  });
  const calls: string[] = [];
  const stubborn: AppModule = {
    manifest: { id: 'stubborn', name: 'stubborn', version: '0.0.0', platforms: 'all' },
    start: () => {
      calls.push('start:stubborn');
    },
    stop: () => {
      throw new Error('resource leak');
    },
  };
  const late: AppModule = {
    manifest: { id: 'late', name: 'late', version: '0.0.0', platforms: 'all' },
    start: () => {
      calls.push('start:late');
    },
    stop: () => {
      calls.push('stop:late');
    },
  };

  await app.start([stubborn]);
  const stopped = app.stop();
  // Queued, not awaited: the failure is not recorded yet, so only the check
  // inside the queued transition can stop this start from re-arming stubborn.
  const queued = app.start([late]);

  await stopped;
  await assert.rejects(queued, /\[omp:app\] restart refused/);
  await assert.rejects(app.start(), /restart refused.*stubborn/);
  await assert.rejects(app.start(), /restart refused.*stubborn/);
  assert.deepEqual(logged, [['stubborn'], ['stubborn'], ['stubborn']]);
  // Nothing was registered and nothing was started twice.
  assert.deepEqual(calls, ['start:stubborn']);
  assert.equal(app.isRunning(), false);
});

test('the app:stopped failure list is a copy, so a listener cannot lift the refusal', async () => {
  const app = createApp({});
  const stubborn: AppModule = {
    manifest: { id: 'copy-guard', name: 'copy-guard', version: '0.0.0', platforms: 'all' },
    start: () => {},
    stop: () => {
      throw new Error('resource leak');
    },
  };
  await app.start([stubborn]);

  const off = app.events.on('app:stopped', (payload) => {
    // A subscriber that rewrites the list it was handed must not be able to
    // decide whether the next start is allowed: it never released anything.
    payload.failed.length = 0;
  });
  await app.stop('test');
  off();

  assert.equal(app.isRunning(), false);
  await assert.rejects(app.start(), /\[omp:app\] restart refused/);
});

test('cleanup enrolled by a start that later rejected still runs, exactly once', async () => {
  const app = createApp({});
  const ran: string[] = [];
  const entry = (id: string): AppModule => ({
    manifest: { id, name: id, version: '0.0.0', platforms: 'all' },
    start: () => {},
  });

  const started = app.start([entry('dup-host'), entry('dup-host')]);
  // Enrolled while that transition is still queued: the batch is rejected for a
  // duplicate id, and the app ends up not running with this task still enrolled.
  app.onShutdown('host:socket', () => {
    ran.push('host:socket');
  });

  await assert.rejects(started, /duplicate module id/);
  assert.equal(app.isRunning(), false);

  await app.stop('after-rejected-start');
  assert.deepEqual(ran, ['host:socket']);

  // A repeated stop must not release the same resource a second time.
  await app.stop('again');
  assert.deepEqual(ran, ['host:socket']);
});

test('a disposer enrolled after the release pass still runs exactly once', async () => {
  const app = createApp({});
  const ran: string[] = [];
  let finishRelease: () => void = () => {};
  const releaseInFlight = new Promise<void>((resolve) => {
    finishRelease = resolve;
  });

  // Nothing has run, so this stop only closes the release pass of the stopped cycle.
  await app.stop('before-any-start');

  app.onShutdown('late:socket', () =>
    releaseInFlight.then(() => {
      ran.push('late:socket');
      throw new Error('late release failed');
    }),
  );

  // A stop() waits for a release that started outside its own pass: it must
  // not resolve while that release is still in flight.
  let stopReturned = false;
  const stopped = app.stop('wait-for-late-release').then(() => {
    stopReturned = true;
  });
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  assert.equal(stopReturned, false);

  finishRelease();
  await stopped;
  assert.equal(stopReturned, true);
  assert.deepEqual(ran, ['late:socket']);

  // The failure it reported is what the next start is refused on: the resource
  // may still be held, and the release must not happen a second time either.
  await assert.rejects(app.start(), /\[omp:app\] restart refused/);
  await app.stop('again');
  assert.deepEqual(ran, ['late:socket']);
});

test('a start queued behind a late cleanup waits for its outcome', async () => {
  const app = createApp({});
  await app.start([]);
  await app.stop('first-cycle'); // closes the release pass

  let finishRelease: () => void = () => {};
  const releaseOutcome = new Promise<void>((_resolve, reject) => {
    finishRelease = () => reject(new Error('late release failed'));
  });
  app.onShutdown('late:socket', () => releaseOutcome);

  // Neither the repeated stop() nor the next start() may pass while the release
  // is still in flight: the start must see the failure that release records.
  const stopped = app.stop('while-late-release');
  const started = app.start([]).then(
    () => 'started',
    () => 'refused',
  );

  finishRelease();
  await stopped;
  assert.equal(await started, 'refused');
  assert.equal(app.isRunning(), false);
});

test('a late release cancelled before it starts never runs', async () => {
  const app = createApp({});
  await app.stop('before-any-start'); // closes the release pass

  const ran: string[] = [];
  const cancel = app.onShutdown('late:cancelled', () => {
    ran.push('late:cancelled');
  });
  cancel();

  await app.stop('after-cancel');
  assert.deepEqual(ran, []);
});

test('a late release that already started cannot be cancelled out of the outcome', async () => {
  const app = createApp({});
  await app.stop('before-any-start'); // closes the release pass

  const ran: string[] = [];
  const cancel = app.onShutdown('late:started', () => {
    ran.push('late:started');
    throw new Error('late release failed');
  });
  // One macrotask: the deferred release has definitely started, so cancelling
  // now cannot revoke it - it runs, its failure is recorded, and a start that
  // would re-acquire the resource is refused.
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  cancel();

  await app.stop('wait-for-started-release');
  assert.deepEqual(ran, ['late:started']);
  await assert.rejects(app.start(), /\[omp:app\] restart refused/);
});

test('an unnamed shutdown participant is still recorded when its release fails', async () => {
  const app = createApp({});
  await app.start([]);
  app.onShutdown('', () => {
    throw new Error('nameless release failed');
  });

  const seen: string[][] = [];
  const off = app.events.on('app:stopped', (payload) => {
    seen.push(payload.failed.slice());
  });
  await app.stop('nameless');
  off();

  // The whole reported list is checked, not membership of one element: an
  // empty name must not make a failed release invisible to the outcome, and
  // the recorded failure is what the next start is refused on.
  assert.deepEqual(seen, [['<unnamed>']]);
  await assert.rejects(app.start(), /\[omp:app\] restart refused/);
});

test('a stop waits for a release enrolled while it was already waiting', async () => {
  const app = createApp({});
  await app.stop('before-any-start'); // closes the release pass

  const ran: string[] = [];
  let finishParent: () => void = () => {};
  let finishChild: () => void = () => {};
  const parentRelease = new Promise<void>((resolve) => {
    finishParent = resolve;
  });
  const childRelease = new Promise<void>((resolve) => {
    finishChild = resolve;
  });

  // The parent's task finishes on a later event-loop turn and enrolls the
  // child there: a resource acquired during the shutdown can be released on
  // a turn after the stop's wait has already taken its snapshot of the
  // waiting list. A one-shot wait cannot see the child and would resolve the
  // stop with the child still in flight. Only a wait that re-checks sees it.
  app.onShutdown('late:parent', () =>
    parentRelease.then(() => {
      ran.push('late:parent');
      return new Promise<void>((resolve) => {
        setTimeout(() => {
          app.onShutdown('late:child', () =>
            childRelease.then(() => {
              ran.push('late:child');
              throw new Error('late child failed');
            }),
          );
          resolve();
        }, 0);
      });
    }),
  );

  let stopReturned = false;
  const stopped = app.stop('nested-late').then(() => {
    stopReturned = true;
  });

  // Open the parent's gate: the parent runs and enrolls the child during the
  // wait. The stop must still be pending - the child is now part of the list
  // this stop is waiting for. Two turns: the child's enrollment is its own
  // timer callback, queued before this second one, so the checkpoint below
  // always observes the state after the enrollment has landed.
  finishParent();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  assert.equal(stopReturned, false);
  assert.deepEqual(ran, ['late:parent']);

  // The child fails: the stop stays pending until its gate opens, and the
  // failure it records is what the next start is refused on.
  finishChild();
  await stopped;
  assert.equal(stopReturned, true);
  assert.deepEqual(ran, ['late:parent', 'late:child']);
  await assert.rejects(app.start(), /\[omp:app\] restart refused/);
});

test('a cancel posted after enrollment cannot beat the release call made in the same step', async () => {
  const app = createApp({});
  await app.stop('before-any-start'); // closes the release pass

  const order: string[] = [];
  const cancel = app.onShutdown('late:boundary', () => {
    order.push('release');
  });

  // Queued one microtask after enrollment. The release checks cancellation in
  // the same microtask step that calls the task, so the release has started
  // before this cancel lands: the order proves the check and the call are one
  // step, and the cancel cannot revoke a release that already began.
  void Promise.resolve().then(() => {
    order.push('cancel');
    cancel();
  });

  await app.stop('after-boundary');
  assert.deepEqual(order, ['release', 'cancel']);
});

test('a release enrolled while the start gate is between wait passes is never armed over', async () => {
  const app = createApp({});
  await app.start([]);
  await app.stop('first-cycle'); // closes the release pass

  let finishParent: () => void = () => {};
  let finishChild: () => void = () => {};
  const parentRelease = new Promise<void>((resolve) => {
    finishParent = resolve;
  });
  const childRelease = new Promise<void>((resolve) => {
    finishChild = resolve;
  });

  // The parent's task, as it finishes, enrolls the child: the registration
  // lands while the start gate is already waiting on the parent's list, so
  // the child joins the wait from between two passes. A gate that decided
  // after its wait resolved would arm the start over the in-flight child.
  app.onShutdown('late:parent', () =>
    parentRelease.then(() => {
      app.onShutdown('late:child', () =>
        childRelease.then(() => {
          throw new Error('child release failed');
        }),
      );
      // The parent itself releases cleanly; only the child is in flight.
    }),
  );

  let decided = false;
  const started = app.start([]).then(
    () => {
      decided = true;
      return 'started';
    },
    () => {
      decided = true;
      return 'refused';
    },
  );

  // Open the parent's gate: the parent finishes and enrolls the child while
  // the gate is between passes. Two turns: the child's enrollment is queued
  // before this checkpoint, so the checkpoint observes the gate already
  // holding the child - the start must neither complete nor refuse yet.
  finishParent();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  assert.equal(decided, false);
  assert.equal(app.isRunning(), true);

  // The child fails: the gate waits for its outcome, records the failure, and
  // refuses the start in the same step - the child never got armed over.
  finishChild();
  assert.equal(await started, 'refused');
  assert.equal(app.isRunning(), false);
});

test('a start that exhausts its wait bound refuses instead of arming over in-flight releases', async () => {
  const app = createApp({});
  await app.start([]);
  await app.stop('first-cycle'); // closes the release pass

  // Each release, as it finishes, enrolls the next one: the list never runs
  // empty while the gate is waiting, so the gate reaches its bound with one
  // release still in flight. Past the bound it must refuse - a wait that
  // merely gives up would let startAll arm a start over that release.
  const gates: ((() => void) | undefined)[] = [];
  const gate = (index: number): Promise<void> =>
    new Promise<void>((resolve) => {
      gates[index] = resolve;
    });
  const names = ['late:r1', 'late:r2', 'late:r3', 'late:r4', 'late:r5'];
  const registerRelease = (index: number): void => {
    const name = names[index];
    if (name === undefined) return;
    app.onShutdown(name, () =>
      gate(index).then(() => {
        // The next release enrolls from inside this task's resolution, so it
        // joins the wait before this release settles. The last release
        // enrolls nothing: its gate stays closed and it is the one still in
        // flight when the bound runs out.
        registerRelease(index + 1);
      }),
    );
  };
  registerRelease(0);

  let decided = false;
  const started = app.start([]).then(
    () => {
      decided = true;
      return 'started';
    },
    () => {
      decided = true;
      return 'refused';
    },
  );

  // Open the gates one at a time. The first three openings let each release
  // finish and enroll the next while the gate walks passes 1..3 still
  // finding the list non-empty. Each release task is called one microtask
  // after its enrollment, so the checkpoint below (a macrotask) always runs
  // after the next gate exists.
  for (let i = 0; i < 3; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const resolveGate = gates[i];
    if (resolveGate === undefined) throw new Error(`gate ${i} was never enrolled`);
    resolveGate();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    assert.equal(decided, false);
  }

  // The fourth opening finishes late:r4 and enrolls late:r5; the gate reaches
  // pass 4 with late:r5 still in flight - the bound is exhausted there.
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  const lastGate = gates[3];
  if (lastGate === undefined) throw new Error('gate 3 was never enrolled');
  lastGate();

  // The bound is exhausted: the start is refused on the unconfirmed release
  // name, the app is not running, and the refusal is recorded - a later start
  // is refused too, even with no new release enrolled.
  assert.equal(await started, 'refused');
  assert.equal(app.isRunning(), false);
  await assert.rejects(app.start([]), /restart refused/);
});

test('a stop queued behind a refused restart does not re-clean the previous cycle', async () => {
  const app = createApp({});
  const log: string[] = [];
  const payloads: { reason: string; failed: string[] }[] = [];
  const off = app.events.on('app:stopped', (payload) => {
    payloads.push(payload);
  });

  await app.start([tracked(log, 'mod1')]);
  await app.stop('first-cycle'); // cleans mod1 and closes the release pass

  // A clean stop does not unregister modules, so this queued start rejects
  // inside the cycle on the duplicate id - before registration commits, so
  // the cycle never arms a cleanup pass. The stop queued behind the refused
  // start must drain and log without re-running stopAll over what the first
  // cycle already cleaned, and must not emit a second app:stopped.
  const refused = app.start([tracked(log, 'mod1')]);
  const refusedSettled = refused.then(
    () => undefined,
    () => undefined,
  );
  const stopped = app.stop();

  await Promise.all([refusedSettled, stopped]);
  off();

  assert.deepEqual(log, ['start:mod1', 'stop:mod1']);
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].reason, 'first-cycle');
  assert.equal(app.isRunning(), false);
});

test('a cancel posted after the drain batch left the queue is still honored', async () => {
  const app = createApp({});
  const ran: string[] = [];

  // The victim is enrolled first and the blocker second: the drain copies the
  // queue out in reverse order, so the blocker runs first and the victim
  // second. A cancel between the two lands after the batch already left the
  // queue, where splicing the queue cannot reach the victim anymore.
  const cancelVictim = app.onShutdown('victim', () => {
    ran.push('victim');
  });
  let enterBlocker: () => void = () => {};
  let finishBlocker: () => void = () => {};
  const blockerEntered = new Promise<void>((resolve) => {
    enterBlocker = resolve;
  });
  const blockerGate = new Promise<void>((resolve) => {
    finishBlocker = resolve;
  });
  app.onShutdown('blocker', () => {
    enterBlocker();
    return blockerGate;
  });

  await app.start([]); // Arms the cycle; no modules to clean up.
  const stopped = app.stop();

  // The blocker's release has begun and is gated: the batch was copied out of
  // the queue already, so this cancel cannot reach the victim by splicing.
  await blockerEntered;
  cancelVictim();
  finishBlocker();
  await stopped;

  // The cancel is still honored: the victim never began, so it never runs. A
  // cancel that only splices the (already empty) queue would let it run.
  assert.deepEqual(ran, []);
});

test('a sink that empties the shutdown failure payload cannot lift the restart refusal', async () => {
  const corrupted: string[][] = [];
  const app = createApp({
    sink(record) {
      if (record.message !== 'shutdown cleanup failed after this cycle stopped') return;
      const data = record.data as { tasks?: string[] } | undefined;
      if (!data?.tasks) return;
      corrupted.push(data.tasks.slice());
      // The payload is a copy: emptying the list this sink is handed damages
      // the log record only, never the failure list stop() records.
      data.tasks.length = 0;
    },
  });
  await app.start([tracked([], 'mod1')]);
  await app.stop('first-cycle'); // registers mod1, then cleans up and closes the release pass

  // The hostile manifest getter runs inside registerAll's validation: the
  // cycle has already reset the drained marker, so the enrollment parks in
  // the shutdown queue - and the duplicate id rejects the batch atomically,
  // leaving the cycle unarmed.
  const hostile: AppModule = {
    manifest: {
      get id(): string {
        app.onShutdown('bad', () => {
          throw new Error('bad release failed');
        });
        return 'mod1';
      },
      name: 'hostile',
      version: '0.0.0',
      platforms: 'all',
    },
    start: () => {},
  };

  // Queued, not awaited: the stop below runs behind the refused start and
  // finds the cycle unarmed, so its drain takes the not-armed branch.
  const refused = app.start([hostile]);
  const stopped = app.stop();

  await assert.rejects(refused, /duplicate module id/);
  await stopped;

  // The sink saw the failure list exactly once - and emptying the payload it
  // was handed cannot erase the recorded failure: the refusal below stands.
  assert.equal(corrupted.length, 1);
  assert.deepEqual(corrupted[0], ['bad']);
  await assert.rejects(app.start([]), /\[omp:app\] restart refused/);
  assert.equal(app.isRunning(), false);
});

test('a batch with an unknown dependency is refused before registration: the same id can retry', async () => {
  const app = createApp({});
  const log: string[] = [];

  // 'A' requires 'ghost', which is in neither the registry nor the batch.
  await assert.rejects(
    app.start([tracked(log, 'A', ['ghost'])]),
    /\[omp:modules\] module "A" requires unknown module "ghost"/,
  );
  // The refused batch left no trace: nothing started, nothing registered.
  assert.deepEqual(log, []);

  // The host retries the same id with a resolvable graph - the refused
  // attempt must not have burned it with a duplicate-id registration.
  const report = await app.start([tracked(log, 'A')]);
  assert.deepEqual(report.started, ['A']);
  assert.deepEqual(log, ['start:A']);

  await app.stop();
  assert.deepEqual(log, ['start:A', 'stop:A']);
});

test('a batch whose dependencies cycle is refused: a later clean batch still starts', async () => {
  const app = createApp({});
  const log: string[] = [];

  // A requires B and B requires A: the cycle lives inside the batch alone.
  await assert.rejects(
    app.start([tracked(log, 'A', ['B']), tracked(log, 'B', ['A'])]),
    /\[omp:modules\] dependency cycle: A -> B -> A/,
  );
  assert.deepEqual(log, []);

  // The refused cycle must not poison the registry: a later clean batch
  // starts and stops normally, instead of being rejected by the graph the
  // refused batch left committed.
  const report = await app.start([tracked(log, 'C')]);
  assert.deepEqual(report.started, ['C']);
  await app.stop();
  assert.deepEqual(log, ['start:C', 'stop:C']);
});

test('a dependency filtered out by platform is refused: a corrected batch retries on that platform', async () => {
  const app = createApp({
    platform: { id: 'tizen', formFactor: 'tv', name: 'Samsung Tizen', osVersion: null },
  });
  const log: string[] = [];

  // 'web-only' exists in the batch but is not active on tizen: requiring it
  // is a graph error on this platform, refused before registration.
  await assert.rejects(
    app.start([tracked(log, 'web-only', [], ['webos']), tracked(log, 'tizen-app', ['web-only'])]),
    /\[omp:modules\] module "tizen-app" requires "web-only", which is not available on tizen/,
  );
  assert.deepEqual(log, []);

  // Corrected retry: drop the platform-ineligible dependency.
  const report = await app.start([tracked(log, 'tizen-app')]);
  assert.deepEqual(report.started, ['tizen-app']);
  await app.stop();
  assert.deepEqual(log, ['start:tizen-app', 'stop:tizen-app']);
});

test('a stop queued behind a refused start does not re-stop modules an earlier cycle released', async () => {
  const app = createApp({});
  const log: string[] = [];

  // Cycle 1: A starts and releases cleanly.
  await app.start([tracked(log, 'A')]);
  await app.stop();
  assert.deepEqual(log, ['start:A', 'stop:A']);

  // Cycle 2: a bad batch (unknown dependency) is refused in flight. The stop
  // queued behind it must find the cycle unarmed and run no module cleanup:
  // A was already released by cycle 1, and the bad batch never started
  // anything - a second stop of A, or a stop of the never-started B, would
  // mean the refused batch armed a cleanup pass over released modules.
  const refused = app.start([tracked(log, 'B', ['ghost'])]);
  const stopped = app.stop();
  await assert.rejects(refused, /requires unknown module "ghost"/);
  await stopped;
  assert.deepEqual(log, ['start:A', 'stop:A']);
  assert.equal(app.isRunning(), false);

  // The registry is intact: the corrected retry starts and stops normally.
  // A restarts too - stopAll never unregisters, restart is by design.
  const report = await app.start([tracked(log, 'B')]);
  assert.deepEqual(report.started, ['A', 'B']);
  await app.stop();
  assert.deepEqual(log, ['start:A', 'stop:A', 'start:A', 'start:B', 'stop:B', 'stop:A']);
});
