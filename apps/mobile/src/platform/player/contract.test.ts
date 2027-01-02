// Player API contract tests (Player Integration spec, section 12) on a fake
// engine that mirrors the native OmpPlayer TurboModule wire. Engine behavior
// is simulated by the fake: source opening, buffering, seek, pause reasons,
// errors and release. The wrapper under test maps this wire onto the contract.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => {
  type Handler = (payload: Record<string, unknown>) => void;
  const defaultCapabilities = {
    platform: 'android',
    progressiveHttp: true,
    hls: true,
    audioTrackSelection: true,
    externalSubtitles: true,
    embeddedSubtitles: true,
    drm: false,
    backgroundAudio: false,
    pictureInPicture: false,
  };
  let holdSnapshots = false;
  const snapshotResolvers: Array<(value: Record<string, unknown>) => void> = [];
  const state = {
    sourceCalls: [] as Array<{ sessionId: string; config: Record<string, unknown> }>,
    playCalls: 0,
    pauseReasons: [] as string[],
    seekCalls: [] as number[],
    volumeCalls: [] as number[],
    releaseCalls: 0,
    audioTrackCalls: [] as string[],
    textTrackCalls: [] as string[],
    sessionId: '',
    positionMs: 0,
    durationMs: -1,
    playbackState: 'idle',
    playWhenReady: false,
    pendingPauseReason: 'user',
    errorCode: undefined as string | undefined,
    errorMessage: undefined as string | undefined,
    handler: null as Handler | null,
    appStateHandler: null as ((value: string) => void) | null,
    capabilities: { ...defaultCapabilities } as Record<string, unknown>,
    tracks: [] as Array<Record<string, unknown>>,
  };

  const emitState = (stateName: string, extra: Record<string, unknown> = {}) => {
    state.handler?.({
      type: 'state',
      sessionId: state.sessionId,
      at: Date.now(),
      state: stateName,
      positionMs: state.positionMs,
      durationMs: state.durationMs,
      ...extra,
    });
  };

  const native = {
    setSource: (sessionId: string, config: Record<string, unknown>) => {
      state.sourceCalls.push({ sessionId, config });
      state.sessionId = sessionId;
      state.positionMs = typeof config.startPositionMs === 'number' ? config.startPositionMs : 0;
      state.durationMs = -1;
      state.playbackState = 'loading';
      state.playWhenReady = config.startPaused !== true;
      state.pendingPauseReason = 'user';
      state.errorCode = undefined;
      state.errorMessage = undefined;
      return Promise.resolve();
    },
    getSnapshot: () => {
      if (holdSnapshots) {
        return new Promise<Record<string, unknown>>((resolve) => {
          snapshotResolvers.push(resolve);
        });
      }
      return Promise.resolve({
        state: state.playbackState,
        positionMs: state.positionMs,
        durationMs: state.durationMs,
        ...(state.errorCode !== undefined ? { errorCode: state.errorCode } : {}),
        ...(state.errorMessage !== undefined ? { errorMessage: state.errorMessage } : {}),
      });
    },
    play: () => {
      state.playCalls += 1;
      if (state.playbackState === 'ready' || state.playbackState === 'paused') {
        state.playWhenReady = true;
        state.playbackState = 'playing';
        emitState('playing');
      }
    },
    pause: (reason: string) => {
      state.pauseReasons.push(reason);
      state.playWhenReady = false;
      if (state.playbackState === 'playing' || state.playbackState === 'ready') {
        state.playbackState = 'paused';
        emitState('paused', { reason });
      } else if (state.playbackState === 'loading') {
        state.pendingPauseReason = reason;
      }
    },
    seekTo: (positionMs: number) => {
      state.seekCalls.push(positionMs);
      let target = Math.max(0, positionMs);
      if (state.durationMs >= 0) target = Math.min(target, state.durationMs);
      state.positionMs = target;
    },
    setVolume: (volume: number) => {
      state.volumeCalls.push(volume);
    },
    selectAudioTrack: (trackId: string) => {
      state.audioTrackCalls.push(trackId);
    },
    selectTextTrack: (trackId: string) => {
      state.textTrackCalls.push(trackId);
    },
    releasePlayer: () => {
      state.releaseCalls += 1;
      state.sessionId = '';
      state.positionMs = 0;
      state.durationMs = -1;
      state.playbackState = 'idle';
    },
    getCapabilities: () => Promise.resolve(state.capabilities),
    getTracks: () => Promise.resolve(state.tracks),
    getLaunchConfig: () => Promise.resolve({}),
    onPlayerEvent: (handler: Handler) => {
      state.handler = handler;
      return {
        remove: () => {
          if (state.handler === handler) state.handler = null;
        },
      };
    },
  };

  return {
    state,
    native,
    reset: () => {
      state.sourceCalls.length = 0;
      state.playCalls = 0;
      state.pauseReasons.length = 0;
      state.seekCalls.length = 0;
      state.volumeCalls.length = 0;
      state.releaseCalls = 0;
      state.audioTrackCalls.length = 0;
      state.textTrackCalls.length = 0;
      state.sessionId = '';
      state.positionMs = 0;
      state.durationMs = -1;
      state.playbackState = 'idle';
      state.playWhenReady = false;
      state.pendingPauseReason = 'user';
      state.errorCode = undefined;
      state.errorMessage = undefined;
      state.handler = null;
      state.appStateHandler = null;
      state.capabilities = { ...defaultCapabilities };
      state.tracks = [];
      holdSnapshots = false;
      snapshotResolvers.length = 0;
    },
    setAppStateHandler: (handler: ((value: string) => void) | null) => {
      state.appStateHandler = handler;
    },
    emitAppState: (value: string) => state.appStateHandler?.(value),
    setHoldSnapshots: (value: boolean) => {
      holdSnapshots = value;
    },
    releaseSnapshots: (value: Record<string, unknown>) => {
      const pending = snapshotResolvers.splice(0, snapshotResolvers.length);
      for (const resolve of pending) resolve(value);
    },
    /** Engine-side pause (for example audio focus loss). */
    pause: (reason: string) => {
      if (state.playbackState === 'playing' || state.playbackState === 'ready') {
        state.playbackState = 'paused';
        emitState('paused', { reason });
      }
    },
    /** Opens the current source directly as paused, without a preceding ready event. */
    openPaused: (durationMs: number, reason = 'user') => {
      state.durationMs = durationMs;
      state.playbackState = 'paused';
      state.playWhenReady = false;
      state.pendingPauseReason = reason;
      emitState('paused', { reason });
    },
    /** Opens the current source: ready, then playing (or paused if paused while loading). */
    open: (durationMs: number) => {
      state.durationMs = durationMs;
      state.playbackState = 'ready';
      emitState('ready');
      if (state.playWhenReady) {
        state.playbackState = 'playing';
        emitState('playing');
      } else {
        state.playbackState = 'paused';
        emitState('paused', { reason: state.pendingPauseReason });
      }
    },
    advance: (ms: number) => {
      if (state.playbackState === 'playing') state.positionMs += ms;
    },
    end: () => {
      state.playbackState = 'ended';
      if (state.durationMs > 0) state.positionMs = state.durationMs;
      emitState('ended');
    },
    fail: (errorCode: string, errorMessage: string) => {
      state.playbackState = 'error';
      state.errorCode = errorCode;
      state.errorMessage = errorMessage;
      state.handler?.({
        type: 'error',
        sessionId: state.sessionId,
        at: Date.now(),
        positionMs: state.positionMs,
        durationMs: state.durationMs,
        errorCode,
        errorMessage,
      });
    },
  };
});

vi.mock('react-native', () => ({
  AppState: {
    currentState: 'active',
    addEventListener: (_event: string, handler: (value: string) => void) => {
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
import type { Player, PlayerEvent } from './types';

const flush = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};

function collect(player: Player): PlayerEvent[] {
  const events: PlayerEvent[] = [];
  player.onEvent((event) => events.push(event));
  return events;
}

describe('Player API contract (spec section 12)', () => {
  beforeEach(() => {
    fake.reset();
  });

  it('emits ready -> started -> position -> paused -> ended, ended once', async () => {
    const player = createPlayer();
    const events = collect(player);
    await player.setSource({ url: 'http://lan/stream' });
    fake.open(1000);
    fake.advance(250);
    player.seekTo(600);
    await flush();
    fake.pause('user');
    fake.end();

    expect(events.map((event) => event.type)).toEqual([
      'ready',
      'started',
      'position',
      'paused',
      'ended',
    ]);
    const ended = events.filter((event) => event.type === 'ended');
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ positionMs: 1000, durationMs: 1000 });
    expect(ended[0]!.durationMs).toBeGreaterThan(0);
    expect(events.some((event) => event.type === 'stopped')).toBe(false);
    player.destroy();
  });

  it('stopped with any reason does not produce ended', async () => {
    const user = createPlayer();
    const userEvents = collect(user);
    await user.setSource({ url: 'A' });
    fake.open(1000);
    user.stop('user');
    await flush();
    expect(userEvents.filter((event) => event.type === 'stopped')).toMatchObject([
      { reason: 'user' },
    ]);
    expect(userEvents.some((event) => event.type === 'ended')).toBe(false);
    user.destroy();

    const close = createPlayer();
    const closeEvents = collect(close);
    await close.setSource({ url: 'A' });
    fake.open(1000);
    close.destroy();
    expect(closeEvents.filter((event) => event.type === 'stopped')).toMatchObject([
      { reason: 'close' },
    ]);
    expect(closeEvents.some((event) => event.type === 'ended')).toBe(false);

    const switchPlayer = createPlayer();
    const switchEvents = collect(switchPlayer);
    await switchPlayer.setSource({ url: 'A' });
    fake.open(1000);
    await switchPlayer.setSource({ url: 'B' });
    expect(switchEvents.filter((event) => event.type === 'stopped')).toMatchObject([
      { reason: 'switch' },
    ]);
    expect(switchEvents.some((event) => event.type === 'ended')).toBe(false);
    switchPlayer.destroy();
  });

  it('setSource during an active session sends one stopped(switch) and a new sessionId', async () => {
    const player = createPlayer();
    const events = collect(player);
    await player.setSource({ url: 'A' });
    const sessionA = fake.state.sourceCalls[0]!.sessionId;
    fake.open(1000);
    await player.setSource({ url: 'B' });
    const sessionB = fake.state.sourceCalls[1]!.sessionId;
    expect(sessionB).not.toBe(sessionA);

    const stopped = events.filter(
      (event): event is Extract<PlayerEvent, { type: 'stopped' }> => event.type === 'stopped',
    );
    expect(stopped).toHaveLength(1);
    expect(stopped[0]).toMatchObject({ reason: 'switch', sessionId: sessionA });
    fake.open(1000);
    const started = events.filter(
      (event): event is Extract<PlayerEvent, { type: 'started' }> => event.type === 'started',
    );
    expect(started[started.length - 1]).toMatchObject({ sessionId: sessionB });
    player.destroy();
  });

  it('seek emits position at once; a loading seek applies to the first started', async () => {
    const player = createPlayer();
    const events = collect(player);
    await player.setSource({ url: 'A' });
    fake.open(10000);
    fake.advance(1000);
    player.seekTo(2500);
    await flush();
    const positions = events.filter(
      (event): event is Extract<PlayerEvent, { type: 'position' }> => event.type === 'position',
    );
    expect(positions[positions.length - 1]).toMatchObject({ positionMs: 2500 });
    player.destroy();

    const loadingPlayer = createPlayer();
    const loadingEvents = collect(loadingPlayer);
    await loadingPlayer.setSource({ url: 'A', startPositionMs: 400 });
    loadingPlayer.seekTo(1500);
    expect(loadingEvents.some((event) => event.type === 'position')).toBe(false);
    fake.open(10000);
    const started = loadingEvents.filter(
      (event): event is Extract<PlayerEvent, { type: 'started' }> => event.type === 'started',
    );
    expect(started[0]).toMatchObject({ positionMs: 1500 });
    loadingPlayer.destroy();
  });

  it('pauses once on background and ignores play() in background', async () => {
    const player = createPlayer();
    const events = collect(player);
    await player.setSource({ url: 'A' });
    fake.open(10000);
    fake.emitAppState('background');
    expect(fake.state.pauseReasons).toEqual(['background']);
    expect(events.filter((event) => event.type === 'paused')).toMatchObject([
      { reason: 'background' },
    ]);
    fake.emitAppState('background');
    expect(fake.state.pauseReasons).toEqual(['background']);
    expect(events.filter((event) => event.type === 'paused')).toHaveLength(1);

    const playCalls = fake.state.playCalls;
    player.play();
    expect(fake.state.playCalls).toBe(playCalls);
    player.destroy();
  });

  it('pauses with audio-focus and does not resume when focus returns', async () => {
    const player = createPlayer();
    const events = collect(player);
    await player.setSource({ url: 'A' });
    fake.open(10000);
    fake.pause('audio-focus');
    expect(events.filter((event) => event.type === 'paused')).toMatchObject([
      { reason: 'audio-focus' },
    ]);
    expect(fake.state.playCalls).toBe(0);
    await flush();
    expect(events.filter((event) => event.type === 'started')).toHaveLength(1);
    expect(fake.state.playCalls).toBe(0);
    player.destroy();
  });

  it('close without a terminal event still saves progress via getSnapshot()', async () => {
    const player = createPlayer();
    const events = collect(player);
    await player.setSource({ url: 'A' });
    fake.open(10000);
    fake.advance(4000);
    const snap = await player.getSnapshot();
    expect(snap).toMatchObject({ state: 'playing', positionMs: 4000, durationMs: 10000 });
    expect(events.some((event) => event.type === 'ended' || event.type === 'stopped')).toBe(false);
    player.destroy();
    expect(events.filter((event) => event.type === 'stopped')).toMatchObject([{ reason: 'close' }]);
  });

  it('position and paused events are not terminal', async () => {
    const player = createPlayer();
    const events = collect(player);
    await player.setSource({ url: 'A' });
    fake.open(10000);
    player.seekTo(2000);
    await flush();
    fake.pause('user');
    expect(events.map((event) => event.type)).toEqual(['ready', 'started', 'position', 'paused']);
    expect(events.some((event) => event.type === 'ended' || event.type === 'stopped')).toBe(false);
    player.destroy();
  });

  it('an engine error gives state error and one stopped(error) with a table code', async () => {
    const player = createPlayer();
    const events = collect(player);
    await player.setSource({ url: 'A' });
    fake.open(1000);
    fake.fail('ERROR_CODE_IO_NETWORK_CONNECTION_FAILED', 'connect failed');
    fake.fail('ERROR_CODE_IO_NETWORK_CONNECTION_FAILED', 'connect failed again');

    const stopped = events.filter(
      (event): event is Extract<PlayerEvent, { type: 'stopped' }> => event.type === 'stopped',
    );
    expect(stopped).toHaveLength(1);
    expect(stopped[0]).toMatchObject({
      reason: 'error',
      error: { code: 'network_unavailable', message: 'connect failed' },
    });
    expect(events.some((event) => event.type === 'ended')).toBe(false);
    const snap = await player.getSnapshot();
    expect(snap).toMatchObject({
      state: 'error',
      error: { code: 'network_unavailable', message: 'connect failed' },
    });
    player.destroy();
  });

  it('maps TLS causes by tls.mode and passes contract codes through', async () => {
    const pinned = createPlayer();
    const pinnedEvents = collect(pinned);
    await pinned.setSource({
      url: 'https://host/stream',
      tls: { mode: 'pinned', fingerprint: 'abc' },
    });
    fake.open(1000);
    fake.fail('ERROR_CODE_IO_UNSPECIFIED', 'javax.net.ssl.SSLHandshakeException: pin');
    expect(pinnedEvents.filter((event) => event.type === 'stopped')).toMatchObject([
      { reason: 'error', error: { code: 'tls_pin_mismatch' } },
    ]);
    pinned.destroy();

    const validated = createPlayer();
    const validatedEvents = collect(validated);
    await validated.setSource({ url: 'https://host/stream', tls: { mode: 'validated' } });
    fake.open(1000);
    fake.fail('ERROR_CODE_IO_UNSPECIFIED', 'javax.net.ssl.SSLHandshakeException: cert');
    expect(validatedEvents.filter((event) => event.type === 'stopped')).toMatchObject([
      { reason: 'error', error: { code: 'tls_certificate_invalid' } },
    ]);
    validated.destroy();

    const contractCode = createPlayer();
    const contractEvents = collect(contractCode);
    await contractCode.setSource({ url: 'A' });
    fake.open(1000);
    fake.fail('tls_pin_mismatch', 'pin');
    expect(contractEvents.filter((event) => event.type === 'stopped')).toMatchObject([
      { reason: 'error', error: { code: 'tls_pin_mismatch', message: 'pin' } },
    ]);
    contractCode.destroy();
  });

  it('fails an invalid source with source_invalid without starting the engine', async () => {
    const player = createPlayer();
    const events = collect(player);
    await player.setSource({ url: '   ' });
    expect(fake.state.sourceCalls).toHaveLength(0);
    expect(events.filter((event) => event.type === 'stopped')).toMatchObject([
      { reason: 'error', error: { code: 'source_invalid' } },
    ]);
    expect(await player.getSnapshot()).toMatchObject({
      state: 'error',
      error: { code: 'source_invalid' },
    });
    player.destroy();

    const pinned = createPlayer();
    const pinnedEvents = collect(pinned);
    await pinned.setSource({ url: 'https://host/stream', tls: { mode: 'pinned' } });
    expect(fake.state.sourceCalls).toHaveLength(0);
    expect(pinnedEvents.filter((event) => event.type === 'stopped')).toMatchObject([
      { reason: 'error', error: { code: 'source_invalid' } },
    ]);
    pinned.destroy();

    const unsupported = createPlayer();
    const unsupportedEvents = collect(unsupported);
    fake.state.capabilities = { ...fake.state.capabilities, hls: false };
    await unsupported.setSource({ url: 'http://lan/master.m3u8', kind: 'hls' });
    expect(fake.state.sourceCalls).toHaveLength(0);
    expect(unsupportedEvents.filter((event) => event.type === 'stopped')).toMatchObject([
      { reason: 'error', error: { code: 'unsupported_format' } },
    ]);
    unsupported.destroy();
  });

  it('a failed engine setSource ends the session with stopped(error)', async () => {
    const player = createPlayer();
    const events = collect(player);
    const native = fake.native as { setSource: (...args: unknown[]) => Promise<void> };
    const original = native.setSource;
    native.setSource = () =>
      Promise.reject(Object.assign(new Error('url is missing'), { code: 'PLAYER_BAD_SOURCE' }));
    await player.setSource({ url: 'A' });
    native.setSource = original;
    expect(events.filter((event) => event.type === 'stopped')).toMatchObject([
      { reason: 'error', error: { code: 'source_invalid', message: 'url is missing' } },
    ]);
    expect(await player.getSnapshot()).toMatchObject({
      state: 'error',
      error: { code: 'source_invalid' },
    });
    player.destroy();
  });

  it('stop() during a pending setSource does not start the old session', async () => {
    const player = createPlayer();
    const events = collect(player);
    await player.setSource({ url: 'A' });
    fake.open(1000);
    fake.setHoldSnapshots(true);
    const switchToB = player.setSource({ url: 'B' });
    await flush();
    player.stop('user');
    await flush();
    fake.setHoldSnapshots(false);
    fake.releaseSnapshots({ state: 'playing', positionMs: 500, durationMs: 1000 });
    await switchToB;
    await flush();

    expect(fake.state.sourceCalls.map((call) => call.config.url)).toEqual(['A']);
    expect(events.some((event) => event.type === 'started' && event.at > 0 && event.positionMs === 500)).toBe(false);
    expect(fake.state.releaseCalls).toBe(1);
    player.destroy();
  });

  it('destroy() from a listener does not send repeated terminal events', async () => {
    const player = createPlayer();
    const events: PlayerEvent[] = [];
    let first = true;
    player.onEvent((event) => {
      events.push(event);
      if (event.type === 'ended' && first) {
        first = false;
        player.destroy();
      }
    });
    await player.setSource({ url: 'A' });
    fake.open(1000);
    fake.end();
    expect(events.filter((event) => event.type === 'ended')).toHaveLength(1);
    expect(events.some((event) => event.type === 'stopped')).toBe(false);
    expect(fake.state.releaseCalls).toBe(1);
    expect(player.onEvent(() => undefined)).toBeTypeOf('function');
  });

  it('destroy() from a stopped(close) listener releases the engine once', async () => {
    const player = createPlayer();
    const events: PlayerEvent[] = [];
    let first = true;
    player.onEvent((event) => {
      events.push(event);
      if (event.type === 'stopped' && first) {
        first = false;
        player.destroy();
      }
    });
    await player.setSource({ url: 'A' });
    fake.open(1000);
    player.destroy();
    expect(events.filter((event) => event.type === 'stopped')).toHaveLength(1);
    expect(fake.state.releaseCalls).toBe(1);
  });

  it('clamps volume to 0..1, defaults to 1 and keeps it across setSource', async () => {
    const player = createPlayer();
    await player.setSource({ url: 'A' });
    expect(fake.state.volumeCalls).toEqual([1]);
    player.setVolume(0.4);
    expect(fake.state.volumeCalls[fake.state.volumeCalls.length - 1]).toBe(0.4);
    player.setVolume(-2);
    expect(fake.state.volumeCalls[fake.state.volumeCalls.length - 1]).toBe(0);
    player.setVolume(3);
    expect(fake.state.volumeCalls[fake.state.volumeCalls.length - 1]).toBe(1);
    player.setVolume(0.5);
    await player.setSource({ url: 'B' });
    expect(fake.state.sourceCalls[fake.state.sourceCalls.length - 1]!.config.volume).toBe(0.5);
    expect(fake.state.volumeCalls[fake.state.volumeCalls.length - 1]).toBe(0.5);
    player.destroy();
  });

  it('passes startPositionMs to the engine and clamps negative values to 0', async () => {
    const player = createPlayer();
    const events = collect(player);
    await player.setSource({ url: 'A', startPositionMs: 4000 });
    expect(fake.state.sourceCalls[0]!.config.startPositionMs).toBe(4000);
    fake.open(10000);
    const started = events.filter(
      (event): event is Extract<PlayerEvent, { type: 'started' }> => event.type === 'started',
    );
    expect(started[0]).toMatchObject({ positionMs: 4000 });
    await player.setSource({ url: 'B', startPositionMs: -50 });
    expect(fake.state.sourceCalls[1]!.config.startPositionMs).toBe(0);
    player.destroy();
  });

  it('applies a loading seek when the source opens paused', async () => {
    const player = createPlayer();
    const events = collect(player);
    await player.setSource({ url: 'A' });
    player.pause();
    player.seekTo(1500);
    fake.open(10000);
    await flush();
    expect(fake.state.seekCalls).toContain(1500);
    expect(events.filter((event) => event.type === 'paused')).toMatchObject([
      { reason: 'user', positionMs: 1500 },
    ]);
    expect(await player.getSnapshot()).toMatchObject({ state: 'paused', positionMs: 1500 });
    player.destroy();
  });

  it('applies a loading seek when the engine opens directly paused', async () => {
    const player = createPlayer();
    const events = collect(player);
    await player.setSource({ url: 'A' });
    player.pause();
    player.seekTo(1500);
    fake.openPaused(10000);
    await flush();
    expect(fake.state.seekCalls).toContain(1500);
    expect(events.filter((event) => event.type === 'paused')).toMatchObject([
      { reason: 'user', positionMs: 1500 },
    ]);
    expect(await player.getSnapshot()).toMatchObject({ state: 'paused', positionMs: 1500 });
    player.destroy();
  });

  it('releases the engine when a switch fails before native setSource', async () => {
    const player = createPlayer();
    const events = collect(player);
    await player.setSource({ url: 'A' });
    fake.open(1000);
    await player.setSource({ url: '' });
    expect(fake.state.releaseCalls).toBe(1);

    await player.setSource({ url: 'B' });
    fake.open(1000);
    fake.state.capabilities = { ...fake.state.capabilities, hls: false };
    await player.setSource({ url: 'http://lan/master.m3u8', kind: 'hls' });
    expect(fake.state.releaseCalls).toBe(2);
    const stopped = events.filter(
      (event): event is Extract<PlayerEvent, { type: 'stopped' }> => event.type === 'stopped',
    );
    expect(stopped).toMatchObject([
      { reason: 'switch' },
      { reason: 'error', error: { code: 'source_invalid' } },
      { reason: 'switch' },
      { reason: 'error', error: { code: 'unsupported_format' } },
    ]);
    player.destroy();
  });

  it('starts a backgrounded source paused without autoplay', async () => {
    const player = createPlayer();
    const events = collect(player);
    fake.emitAppState('background');
    await player.setSource({ url: 'A' });
    expect(fake.state.sourceCalls[0]!.config.startPaused).toBe(true);
    expect(fake.state.playCalls).toBe(0);
    fake.open(10000);
    expect(events.filter((event) => event.type === 'started')).toHaveLength(0);
    expect(events.filter((event) => event.type === 'paused')).toMatchObject([
      { reason: 'background' },
    ]);
    player.destroy();
  });

  it('keeps a pause that arrives before the engine starts the source', async () => {
    const player = createPlayer();
    const events = collect(player);
    const native = fake.native as unknown as {
      setSource: (sessionId: string, config: Record<string, unknown>) => Promise<void>;
    };
    const original = native.setSource;
    let releaseSetSource: () => void = () => undefined;
    native.setSource = (sessionId, config) => {
      const opened = original(sessionId, config);
      return new Promise<void>((resolve) => {
        releaseSetSource = () => {
          void opened.then(() => resolve());
        };
      });
    };
    const opening = player.setSource({ url: 'A' });
    await flush();
    player.pause();
    releaseSetSource();
    await opening;
    native.setSource = original;
    expect(fake.state.pauseReasons).toContain('user');
    fake.open(10000);
    expect(events.filter((event) => event.type === 'started')).toHaveLength(0);
    expect(events.filter((event) => event.type === 'paused')).toMatchObject([
      { reason: 'user' },
    ]);
    player.destroy();
  });

  it('keeps engine types out of the public player types', () => {
    const source = readFileSync(fileURLToPath(new URL('./types.ts', import.meta.url)), 'utf8');
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(code).not.toMatch(/\bimport\b/);
    expect(code).not.toMatch(/\brequire\s*\(/);
    expect(code).not.toMatch(/media3|exoplayer|avplayer|react-native/i);
  });
});
