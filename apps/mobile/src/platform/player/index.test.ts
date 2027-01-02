// Player API wrapper tests. The native OmpPlayer TurboModule does not exist
// in the plain-Node vitest environment, so 'react-native' is mocked with a
// fake that mirrors the surfaces the wrapper uses (TurboModuleRegistry and
// AppState). The fake records setSource calls and lets the test deliver native
// events and control snapshot timing.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => {
  const calls: Array<{ sessionId: string; url: string }> = [];
  const pauseReasons: string[] = [];
  let releaseCalls = 0;
  const snapshotResolvers: Array<(value: Record<string, unknown>) => void> = [];
  let eventHandler: ((payload: Record<string, unknown>) => void) | null = null;
  let appStateHandler: ((state: string) => void) | null = null;
  let holdSnapshots = false;
  const native = {
    setSource: (sessionId: string, config: Record<string, unknown>) => {
      calls.push({ sessionId, url: String(config.url) });
      return Promise.resolve();
    },
    getSnapshot: () => {
      if (holdSnapshots) {
        return new Promise((resolve) => {
          snapshotResolvers.push(resolve);
        });
      }
      return Promise.resolve({ state: 'playing', positionMs: 0, durationMs: 1000 });
    },
    play: () => undefined,
    pause: (reason: string) => {
      pauseReasons.push(reason);
    },
    seekTo: () => undefined,
    setVolume: () => undefined,
    selectAudioTrack: () => undefined,
    selectTextTrack: () => undefined,
    releasePlayer: () => {
      releaseCalls += 1;
    },
    getCapabilities: () => Promise.resolve({}),
    getTracks: () => Promise.resolve([]),
    getLaunchConfig: () => Promise.resolve({}),
    onPlayerEvent: (handler: (payload: Record<string, unknown>) => void) => {
      eventHandler = handler;
      return {
        remove: () => {
          eventHandler = null;
        },
      };
    },
  };
  return {
    calls,
    pauseReasons,
    native,
    setAppStateHandler: (handler: ((state: string) => void) | null) => {
      appStateHandler = handler;
    },
    get releaseCalls() {
      return releaseCalls;
    },
    reset: () => {
      calls.length = 0;
      pauseReasons.length = 0;
      releaseCalls = 0;
    },
    emit: (payload: Record<string, unknown>) => eventHandler?.(payload),
    emitAppState: (state: string) => appStateHandler?.(state),
    setHoldSnapshots: (value: boolean) => {
      holdSnapshots = value;
    },
    releaseSnapshots: (value: Record<string, unknown>) => {
      const pending = snapshotResolvers.splice(0, snapshotResolvers.length);
      for (const resolve of pending) resolve(value);
    },
  };
});

vi.mock('react-native', () => ({
  AppState: {
    currentState: 'active',
    addEventListener: (_event: string, handler: (state: string) => void) => {
      fake.setAppStateHandler(handler);
      return {
        remove: () => {
          fake.setAppStateHandler(null);
        },
      };
    },
  },
  TurboModuleRegistry: {
    getEnforcing: () => fake.native,
  },
}));

import { createPlayer } from './index';
import type { PlayerEvent } from './types';

const flush = async () => {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
};

describe('createPlayer source switching', () => {
  beforeEach(() => {
    fake.reset();
    fake.setAppStateHandler(null);
    fake.setHoldSnapshots(false);
    fake.releaseSnapshots({});
  });

  it('keeps a newer source when a switch listener starts another setSource', async () => {
    const player = createPlayer();
    let startedC = false;
    player.onEvent((event: PlayerEvent) => {
      if (event.type === 'stopped' && event.reason === 'switch' && !startedC) {
        startedC = true;
        void player.setSource({ url: 'C' });
      }
    });

    await player.setSource({ url: 'A' });
    expect(fake.calls.map((call) => call.url)).toEqual(['A']);
    const sessionA = fake.calls[0]!.sessionId;
    fake.emit({ type: 'state', sessionId: sessionA, state: 'ready', at: 1, durationMs: 1000 });

    fake.setHoldSnapshots(true);
    const switchToB = player.setSource({ url: 'B' });
    await flush();
    fake.setHoldSnapshots(false);
    fake.releaseSnapshots({ state: 'playing', positionMs: 500, durationMs: 1000 });
    await switchToB;
    await flush();

    expect(fake.calls.map((call) => call.url)).toEqual(['A', 'C']);
    player.destroy();
  });

  it('sets the terminal flag before ended listeners can destroy the player', async () => {
    const player = createPlayer();
    let endedCount = 0;
    player.onEvent((event: PlayerEvent) => {
      if (event.type === 'ended') {
        endedCount += 1;
        if (endedCount < 5) player.destroy();
      }
    });
    await player.setSource({ url: 'A' });
    const sessionA = fake.calls[0]!.sessionId;
    fake.emit({ type: 'state', sessionId: sessionA, state: 'ready', at: 1, durationMs: 1000 });
    fake.emit({
      type: 'state',
      sessionId: sessionA,
      state: 'ended',
      at: 2,
      positionMs: 900,
      durationMs: 1000,
    });
    expect(endedCount).toBe(1);
    expect(fake.releaseCalls).toBe(1);
  });

  it('sends one paused event with the requested reason after buffering', async () => {
    const player = createPlayer();
    const paused: PlayerEvent[] = [];
    player.onEvent((event: PlayerEvent) => {
      if (event.type === 'paused') paused.push(event);
    });
    await player.setSource({ url: 'A' });
    const sessionA = fake.calls[0]!.sessionId;
    fake.emit({ type: 'state', sessionId: sessionA, state: 'ready', at: 1, durationMs: 1000 });
    fake.emit({
      type: 'state',
      sessionId: sessionA,
      state: 'playing',
      at: 2,
      positionMs: 100,
      durationMs: 1000,
    });
    fake.emit({
      type: 'state',
      sessionId: sessionA,
      state: 'loading',
      at: 3,
      positionMs: 200,
      durationMs: 1000,
    });
    fake.emitAppState('background');
    expect(fake.pauseReasons).toEqual(['background']);
    fake.emit({
      type: 'state',
      sessionId: sessionA,
      state: 'paused',
      at: 4,
      positionMs: 500,
      durationMs: 1000,
    });
    fake.emit({
      type: 'state',
      sessionId: sessionA,
      state: 'paused',
      at: 5,
      positionMs: 550,
      durationMs: 1000,
    });
    expect(paused).toHaveLength(1);
    expect(paused[0]).toMatchObject({
      type: 'paused',
      positionMs: 500,
      durationMs: 1000,
      reason: 'background',
    });
    player.destroy();
  });

  it('cancels a source switch in progress when stop is called', async () => {
    const player = createPlayer();
    await player.setSource({ url: 'A' });
    const sessionA = fake.calls[0]!.sessionId;
    fake.emit({ type: 'state', sessionId: sessionA, state: 'ready', at: 1, durationMs: 1000 });

    fake.setHoldSnapshots(true);
    const switchToB = player.setSource({ url: 'B' });
    await flush();
    player.stop('user');
    await flush();
    fake.setHoldSnapshots(false);
    fake.releaseSnapshots({ state: 'playing', positionMs: 500, durationMs: 1000 });
    await switchToB;
    await flush();

    expect(fake.calls.map((call) => call.url)).toEqual(['A']);
    expect(fake.releaseCalls).toBe(1);

    await player.setSource({ url: 'C' });
    expect(fake.calls.map((call) => call.url)).toEqual(['A', 'C']);
    player.destroy();
  });
});
