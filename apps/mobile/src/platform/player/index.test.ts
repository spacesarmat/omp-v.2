// Player API wrapper tests. The native OmpPlayer TurboModule does not exist
// in the plain-Node vitest environment, so 'react-native' is mocked with a
// fake that mirrors the surfaces the wrapper uses (TurboModuleRegistry and
// AppState). The fake records setSource calls and lets the test deliver native
// events and control snapshot timing.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => {
  const calls: Array<{ sessionId: string; url: string }> = [];
  const snapshotResolvers: Array<(value: Record<string, unknown>) => void> = [];
  let eventHandler: ((payload: Record<string, unknown>) => void) | null = null;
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
    pause: () => undefined,
    seekTo: () => undefined,
    selectAudioTrack: () => undefined,
    selectTextTrack: () => undefined,
    releasePlayer: () => undefined,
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
    native,
    emit: (payload: Record<string, unknown>) => eventHandler?.(payload),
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
    addEventListener: () => ({ remove: () => undefined }),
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
    fake.calls.length = 0;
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
});
