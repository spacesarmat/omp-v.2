// Unit tests for the splash phase state machine (plan Task 1.6).
//
// Owner decision 2026-12-10 (open question 4 closed, decision 27): no
// new dependencies - vitest fake timers for the logic. DOM criteria
// (classes, aria, focus) are covered by grep checks and the manual
// acceptance checklist (plan Task 3.3), not by a DOM test environment
// (@testing-library/preact and happy-dom are deliberately not added).

import { describe, it, expect, vi, afterEach } from 'vitest';
import { createSplashPhase } from './phase';
import type { SplashPhaseState } from './phase';

function stateTracker(): {
  states: SplashPhaseState[];
  onStateChange: (state: SplashPhaseState) => void;
} {
  const states: SplashPhaseState[] = [];
  return {
    states,
    onStateChange: (state: SplashPhaseState): void => {
      states.push(state);
    },
  };
}

// Flush pending microtasks (promise callbacks) without advancing timers.
async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('createSplashPhase', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('init resolved within the timeout: initializing -> leaving -> ready', async () => {
    vi.useFakeTimers();
    const t = stateTracker();
    const phase = createSplashPhase({
      init: () => Promise.resolve(),
      onStateChange: t.onStateChange,
    });
    phase.start();
    expect(t.states).toEqual(['initializing']);

    await flushMicrotasks();
    expect(t.states).toEqual(['initializing', 'leaving']);

    // The leave fade lasts exactly 180 ms (styles.css transition).
    await vi.advanceTimersByTimeAsync(179);
    expect(t.states).toEqual(['initializing', 'leaving']);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.states).toEqual(['initializing', 'leaving', 'ready']);
  });

  it('no init response within 10 s: error (acceptance criterion 8)', async () => {
    vi.useFakeTimers();
    const t = stateTracker();
    const phase = createSplashPhase({
      init: () => new Promise<void>(() => {}),
      onStateChange: t.onStateChange,
    });
    phase.start();

    await vi.advanceTimersByTimeAsync(9999);
    expect(t.states).toEqual(['initializing']);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.states).toEqual(['initializing', 'error']);
  });

  it('retry() after error: new timer, init called again, reaches ready', async () => {
    vi.useFakeTimers();
    const t = stateTracker();
    let initCalls = 0;
    const phase = createSplashPhase({
      init: () => {
        initCalls += 1;
        if (initCalls === 1) {
          // First attempt never settles: the 10 s timeout drives 'error'.
          return new Promise<void>(() => {});
        }
        return Promise.resolve();
      },
      onStateChange: t.onStateChange,
    });
    phase.start();
    await vi.advanceTimersByTimeAsync(10000);
    expect(t.states).toEqual(['initializing', 'error']);
    expect(initCalls).toBe(1);

    phase.retry();
    expect(initCalls).toBe(2);
    expect(t.states).toEqual(['initializing', 'error', 'initializing']);

    await flushMicrotasks();
    expect(t.states).toEqual([
      'initializing',
      'error',
      'initializing',
      'leaving',
    ]);
    await vi.advanceTimersByTimeAsync(180);
    expect(t.states).toEqual([
      'initializing',
      'error',
      'initializing',
      'leaving',
      'ready',
    ]);
  });

  it('init rejected: error (assistant decision: same scenario as timeout)', async () => {
    vi.useFakeTimers();
    const t = stateTracker();
    const phase = createSplashPhase({
      init: () => Promise.reject(new Error('init failed')),
      onStateChange: t.onStateChange,
    });
    phase.start();
    await flushMicrotasks();
    expect(t.states).toEqual(['initializing', 'error']);
  });

  it('synchronous throw from init behaves like a rejection: error', async () => {
    vi.useFakeTimers();
    const t = stateTracker();
    const phase = createSplashPhase({
      init: () => {
        throw new Error('sync boom');
      },
      onStateChange: t.onStateChange,
    });
    phase.start();
    await flushMicrotasks();
    expect(t.states).toEqual(['initializing', 'error']);
  });

  it('dispose() before the timeout: no state transitions afterwards', async () => {
    vi.useFakeTimers();
    const t = stateTracker();
    const phase = createSplashPhase({
      init: () => new Promise<void>(() => {}),
      onStateChange: t.onStateChange,
    });
    phase.start();
    phase.dispose();

    await vi.advanceTimersByTimeAsync(20000);
    await flushMicrotasks();
    expect(t.states).toEqual(['initializing']);
  });

  it('dispose() during leaving: the ready transition never happens', async () => {
    vi.useFakeTimers();
    const t = stateTracker();
    const phase = createSplashPhase({
      init: () => Promise.resolve(),
      onStateChange: t.onStateChange,
    });
    phase.start();
    await flushMicrotasks();
    expect(t.states).toEqual(['initializing', 'leaving']);

    phase.dispose();
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.states).toEqual(['initializing', 'leaving']);
  });

  it('honours a custom timeoutMs', async () => {
    vi.useFakeTimers();
    const t = stateTracker();
    const phase = createSplashPhase({
      timeoutMs: 500,
      init: () => new Promise<void>(() => {}),
      onStateChange: t.onStateChange,
    });
    phase.start();

    await vi.advanceTimersByTimeAsync(499);
    expect(t.states).toEqual(['initializing']);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.states).toEqual(['initializing', 'error']);
  });

  it('late resolve of a superseded attempt: ignored; the current attempt still works', async () => {
    vi.useFakeTimers();
    const t = stateTracker();
    const resolves: Array<() => void> = [];
    const phase = createSplashPhase({
      init: () =>
        new Promise<void>((resolve) => {
          resolves.push(() => resolve());
        }),
      onStateChange: t.onStateChange,
    });
    phase.start();
    await vi.advanceTimersByTimeAsync(10000);
    expect(t.states).toEqual(['initializing', 'error']);

    phase.retry();
    expect(t.states).toEqual(['initializing', 'error', 'initializing']);

    // Attempt 1 (stale) resolves: the generation guard must ignore it.
    const staleResolve = resolves[0];
    if (staleResolve === undefined) throw new Error('stale resolver missing');
    staleResolve();
    await flushMicrotasks();
    expect(t.states).toEqual(['initializing', 'error', 'initializing']);

    // Attempt 2 (current) resolves: normal leaving -> ready.
    const currentResolve = resolves[1];
    if (currentResolve === undefined) throw new Error('current resolver missing');
    currentResolve();
    await flushMicrotasks();
    expect(t.states).toEqual([
      'initializing',
      'error',
      'initializing',
      'leaving',
    ]);
    await vi.advanceTimersByTimeAsync(180);
    expect(t.states).toEqual([
      'initializing',
      'error',
      'initializing',
      'leaving',
      'ready',
    ]);
  });

  it('late reject of a superseded attempt: ignored, no further error state', async () => {
    vi.useFakeTimers();
    const t = stateTracker();
    const rejects: Array<(reason: Error) => void> = [];
    let calls = 0;
    const phase = createSplashPhase({
      init: () => {
        calls += 1;
        if (calls === 1) {
          return new Promise<void>((_resolve, reject) => {
            rejects.push((reason: Error) => reject(reason));
          });
        }
        // Attempt 2 never settles; its own 10 s timeout stays armed.
        return new Promise<void>(() => {});
      },
      onStateChange: t.onStateChange,
    });
    phase.start();
    await vi.advanceTimersByTimeAsync(10000);
    expect(t.states).toEqual(['initializing', 'error']);

    phase.retry();
    expect(t.states).toEqual(['initializing', 'error', 'initializing']);

    // Stale attempt 1 rejects after the error state is already shown:
    // the guard must ignore it (no second 'error', no transition).
    const staleReject = rejects[0];
    if (staleReject === undefined) throw new Error('stale rejecter missing');
    staleReject(new Error('stale'));
    await flushMicrotasks();
    expect(t.states).toEqual(['initializing', 'error', 'initializing']);

    // Stay below attempt 2's timeout to show nothing else fires.
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.states).toEqual(['initializing', 'error', 'initializing']);
  });
});