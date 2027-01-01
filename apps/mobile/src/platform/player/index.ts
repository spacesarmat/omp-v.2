/**
 * Player API implementation over the native OmpPlayer TurboModule (spike).
 * UI imports only this module and the contract types; engine types never
 * cross the boundary.
 */
import { AppState, TurboModuleRegistry } from 'react-native';
import type { Spec } from '../torrent-engine/NativeOmpPlayer';
import type {
  Player,
  PlayerCapabilities,
  PlayerEvent,
  PlayerSnapshot,
  PlayerSource,
  PlayerState,
  PlayerTrack,
} from './types';

export type * from './types';

function sanitizeState(value: string | undefined): PlayerState {
  switch (value) {
    case 'idle':
    case 'loading':
    case 'ready':
    case 'playing':
    case 'paused':
    case 'ended':
    case 'error':
      return value;
    default:
      return 'idle';
  }
}

function normalizeDuration(value: number | undefined): number | null {
  return value === undefined || value < 0 ? null : value;
}

function newSessionId(): string {
  return `player-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function createPlayer(): Player {
  const native = getNative();
  let sessionId = newSessionId();
  // Incremented for each source; a pending stop or snapshot of an older
  // generation never touches the current run. sourceRequest is bumped before
  // the first await of setSource so a newer call can discard an older one.
  let generation = 0;
  let sourceRequest = 0;
  const listeners = new Set<(event: PlayerEvent) => void>();
  let lastState: PlayerState = 'idle';
  let startedAt: number | null = null;
  let readySent = false;
  let terminalSent = false;
  let destroyed = false;
  let backgrounded = AppState.currentState !== 'active';
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let lastPositionMs = 0;
  let lastDurationMs: number | null = null;
  let lastError: { code?: string; message?: string } = {};
  let pendingPauseReason: 'user' | 'background' | 'audio-focus' | null = null;
  let pending: Promise<void> = Promise.resolve();

  function emit(event: PlayerEvent): void {
    for (const listener of Array.from(listeners)) {
      listener(event);
    }
  }

  function emitTerminal(reason: 'user' | 'close' | 'switch' | 'error'): void {
    if (terminalSent || startedAt === null) return;
    terminalSent = true;
    if (reason === 'error') {
      emit({
        type: 'stopped',
        sessionId,
        at: Date.now(),
        positionMs: lastPositionMs,
        durationMs: lastDurationMs,
        reason: 'error',
      });
      return;
    }
    if (lastState === 'ended') {
      emit({
        type: 'ended',
        sessionId,
        at: Date.now(),
        positionMs: lastPositionMs,
        durationMs: lastDurationMs ?? 0,
      });
      return;
    }
    emit({
      type: 'stopped',
      sessionId,
      at: Date.now(),
      positionMs: lastPositionMs,
      durationMs: lastDurationMs,
      reason,
    });
  }

  async function refreshPosition(emitEvent: boolean, gen = generation): Promise<boolean> {
    const snap = await native.getSnapshot();
    if (destroyed || gen !== generation) return false;
    lastPositionMs = snap.positionMs;
    lastDurationMs = normalizeDuration(snap.durationMs);
    if (emitEvent && startedAt !== null && !terminalSent) {
      emit({
        type: 'position',
        sessionId,
        at: Date.now(),
        positionMs: lastPositionMs,
        durationMs: lastDurationMs,
      });
    }
    return true;
  }

  function startPollTimer(): void {
    if (pollTimer !== null || destroyed) return;
    pollTimer = setInterval(() => {
      if (destroyed || terminalSent || lastState !== 'playing') return;
      void refreshPosition(true).catch(() => undefined);
    }, 2000);
  }

  const subscription = native.onPlayerEvent?.((payload) => {
    if (destroyed || payload.sessionId !== sessionId) return;
    const at = payload.at || Date.now();
    const positionMs = payload.positionMs ?? lastPositionMs;
    const durationMs = normalizeDuration(payload.durationMs);
    lastPositionMs = positionMs;
    lastDurationMs = durationMs;

    if (payload.type === 'error') {
      lastError = {
        ...(payload.errorCode !== undefined ? { code: payload.errorCode } : {}),
        ...(payload.errorMessage !== undefined ? { message: payload.errorMessage } : {}),
      };
      lastState = 'error';
      emitTerminal('error');
      return;
    }
    if (payload.type !== 'state') return;

    const next = sanitizeState(payload.state);
    const previous = lastState;
    lastState = next;
    if (next === 'ready' && !readySent) {
      readySent = true;
      if (startedAt === null) startedAt = at;
      emit({ type: 'ready', sessionId, at, durationMs });
      return;
    }
    if (next === 'playing' && previous !== 'playing' && !terminalSent) {
      pendingPauseReason = null;
      if (!readySent) {
        readySent = true;
        if (startedAt === null) startedAt = at;
        emit({ type: 'ready', sessionId, at, durationMs });
      }
      if (startedAt === null) startedAt = at;
      emit({ type: 'started', sessionId, at, positionMs, durationMs });
      return;
    }
    if (next === 'paused' && previous !== 'paused' && !terminalSent) {
      const reason =
        pendingPauseReason ??
        (payload.reason === 'audio-focus' || payload.reason === 'background'
          ? payload.reason
          : 'user');
      pendingPauseReason = null;
      emit({ type: 'paused', sessionId, at, positionMs, durationMs, reason });
      return;
    }
    if (next === 'ended' && previous !== 'ended' && !terminalSent) {
      terminalSent = true;
      pendingPauseReason = null;
      emit({
        type: 'ended',
        sessionId,
        at,
        positionMs,
        durationMs: durationMs ?? 0,
      });
      return;
    }
  });

  const appStateSub = AppState.addEventListener('change', (next) => {
    backgrounded = next !== 'active';
    if (next !== 'active' && (lastState === 'playing' || lastState === 'loading')) {
      // Pause pending streams too, so playWhenReady cannot start in background.
      pendingPauseReason = 'background';
      native.pause('background');
    }
  });

  return {
    async getCapabilities(): Promise<PlayerCapabilities> {
      const caps = await native.getCapabilities();
      return {
        platform:
          caps.platform === 'android' || caps.platform === 'ios' ? caps.platform : 'unknown',
        progressiveHttp: caps.progressiveHttp,
        hls: caps.hls,
        audioTrackSelection: caps.audioTrackSelection,
        externalSubtitles: caps.externalSubtitles,
        embeddedSubtitles: caps.embeddedSubtitles,
        drm: caps.drm,
        backgroundAudio: caps.backgroundAudio,
        pictureInPicture: caps.pictureInPicture,
      };
    },

    async getSnapshot(): Promise<PlayerSnapshot> {
      const snap = await native.getSnapshot();
      return {
        state: sanitizeState(snap.state),
        positionMs: snap.positionMs,
        durationMs: normalizeDuration(snap.durationMs),
        ...(lastError.code !== undefined ? { errorCode: lastError.code } : {}),
        ...(lastError.message !== undefined ? { errorMessage: lastError.message } : {}),
      };
    },

    async getTracks(): Promise<PlayerTrack[]> {
      const tracks = await native.getTracks();
      return tracks.map((t) => ({
        id: t.id,
        kind: t.kind === 'audio' ? 'audio' : 'text',
        label: t.label,
        ...(t.language !== undefined ? { language: t.language } : {}),
        selected: t.selected,
      }));
    },

    async setSource(source: PlayerSource): Promise<void> {
      if (destroyed) return;
      const request = ++sourceRequest;
      // Finish the previous run before its state is reset.
      if (startedAt !== null && !terminalSent) {
        await refreshPosition(false).catch(() => undefined);
        if (destroyed || request !== sourceRequest) return;
        emitTerminal('switch');
        // A listener may have started a newer source switch synchronously.
        if (destroyed || request !== sourceRequest) return;
      }
      generation += 1;
      const gen = generation;
      const id = newSessionId();
      sessionId = id;
      terminalSent = false;
      readySent = false;
      startedAt = null;
      lastState = 'loading';
      pendingPauseReason = null;
      lastError = {};
      lastPositionMs = 0;
      lastDurationMs = null;
      // A pending stop of the previous source must run before the new one.
      await pending;
      if (destroyed || request !== sourceRequest || gen !== generation) return;
      await native.setSource(id, {
        url: source.url,
        ...(source.kind !== undefined ? { kind: source.kind } : {}),
        ...(source.headers !== undefined ? { headers: source.headers } : {}),
        ...(source.tls?.mode !== undefined ? { tlsMode: source.tls.mode } : {}),
        ...(source.tls?.fingerprint !== undefined
          ? { pinFingerprint: source.tls.fingerprint }
          : {}),
        ...(source.subtitles !== undefined ? { subtitles: source.subtitles } : {}),
      });
      if (destroyed || request !== sourceRequest || gen !== generation) return;
      startPollTimer();
    },

    play(): void {
      if (destroyed || backgrounded) return;
      pendingPauseReason = null;
      native.play();
    },

    pause(): void {
      if (destroyed) return;
      pendingPauseReason = 'user';
      native.pause('user');
    },

    seekTo(positionMs: number): void {
      native.seekTo(Math.max(0, positionMs));
      void refreshPosition(true).catch(() => undefined);
    },

    selectAudioTrack(trackId: string): void {
      native.selectAudioTrack(trackId);
    },

    selectTextTrack(trackId: string | null): void {
      native.selectTextTrack(trackId ?? '');
    },

    stop(reason: 'user' | 'close' | 'switch' | 'error' = 'user'): void {
      if (destroyed) return;
      sourceRequest += 1;
      const gen = generation;
      pending = pending
        .then(async () => {
          if (destroyed || gen !== generation) return;
          await refreshPosition(false, gen).catch(() => undefined);
          if (destroyed || gen !== generation) return;
          emitTerminal(reason);
          lastState = 'idle';
          native.releasePlayer();
        })
        .catch(() => undefined);
    },

    onEvent(listener: (event: PlayerEvent) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    destroy(): void {
      if (destroyed) return;
      emitTerminal('close');
      destroyed = true;
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      subscription?.remove();
      appStateSub.remove();
      native.releasePlayer();
    },
  };
}

function getNative(): Spec {
  return TurboModuleRegistry.getEnforcing<Spec>('OmpPlayer');
}

/** Spike-only: reads adb intent extras passed to MainActivity. */
export async function getPlayerLaunchConfig(): Promise<{
  url?: string;
  subtitleUrl?: string;
  subtitleLabel?: string;
  subtitleLanguage?: string;
  subtitleMimeType?: string;
  tlsMode?: string;
  pinFingerprint?: string;
  scenario?: string;
}> {
  return getNative().getLaunchConfig();
}
