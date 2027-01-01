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

export function createPlayer(): Player {
  const native = getNative();
  const sessionId = `player-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const listeners = new Set<(event: PlayerEvent) => void>();
  let lastState: PlayerState = 'idle';
  let startedAt: number | null = null;
  let readySent = false;
  let terminalSent = false;
  let destroyed = false;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let pendingStopReason: 'user' | 'close' | 'switch' | 'error' | null = null;
  let lastPositionMs = 0;
  let lastDurationMs: number | null = null;
  let lastError: { code?: string; message?: string } = {};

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

  async function refreshPosition(emitEvent: boolean): Promise<void> {
    const snap = await native.getSnapshot();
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
      if (!readySent) {
        readySent = true;
        if (startedAt === null) startedAt = at;
        emit({ type: 'ready', sessionId, at, durationMs });
      }
      if (startedAt === null) startedAt = at;
      emit({ type: 'started', sessionId, at, positionMs, durationMs });
      return;
    }
    if (next === 'paused' && previous === 'playing') {
      const reason =
        payload.reason === 'audio-focus' || payload.reason === 'background'
          ? payload.reason
          : 'user';
      emit({ type: 'paused', sessionId, at, positionMs, durationMs, reason });
      return;
    }
    if (next === 'ended' && previous !== 'ended') {
      emit({
        type: 'ended',
        sessionId,
        at,
        positionMs,
        durationMs: durationMs ?? 0,
      });
      terminalSent = true;
      return;
    }
    if (next === 'idle' && payload.reason === 'release' && startedAt !== null && !terminalSent) {
      emitTerminal(pendingStopReason ?? 'close');
      return;
    }
  });

  const appStateSub = AppState.addEventListener('change', (next) => {
    if (next !== 'active' && lastState === 'playing') {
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
      terminalSent = false;
      readySent = false;
      startedAt = null;
      lastState = 'loading';
      lastError = {};
      lastPositionMs = 0;
      lastDurationMs = null;
      pendingStopReason = null;
      await native.setSource(sessionId, {
        url: source.url,
        ...(source.kind !== undefined ? { kind: source.kind } : {}),
        ...(source.headers !== undefined ? { headers: source.headers } : {}),
        ...(source.tls?.mode !== undefined ? { tlsMode: source.tls.mode } : {}),
        ...(source.tls?.fingerprint !== undefined
          ? { pinFingerprint: source.tls.fingerprint }
          : {}),
        ...(source.subtitles !== undefined ? { subtitles: source.subtitles } : {}),
      });
      if (pollTimer === null) {
        pollTimer = setInterval(() => {
          if (destroyed || terminalSent || lastState !== 'playing') return;
          void refreshPosition(true).catch(() => undefined);
        }, 2000);
      }
    },

    play(): void {
      if (startedAt === null) {
        void refreshPosition(false)
          .catch(() => undefined)
          .finally(() => native.play());
      } else {
        native.play();
      }
    },

    pause(): void {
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
      pendingStopReason = reason;
      void refreshPosition(false)
        .catch(() => undefined)
        .finally(() => {
          emitTerminal(reason);
          lastState = 'idle';
          native.releasePlayer();
        });
    },

    onEvent(listener: (event: PlayerEvent) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    destroy(): void {
      if (destroyed) return;
      pendingStopReason = 'close';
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
