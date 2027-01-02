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
  PlayerError,
  PlayerErrorCode,
  PlayerEvent,
  PlayerSnapshot,
  PlayerSource,
  PlayerState,
  PlayerTrack,
} from './types';

export type * from './types';

const PLAYER_ERROR_CODES = new Set<string>([
  'source_invalid',
  'source_not_found',
  'network_unavailable',
  'http_error',
  'tls_certificate_invalid',
  'tls_pin_mismatch',
  'unsupported_format',
  'decode_failed',
  'source_error',
  'internal_error',
]);

/** Engine error names mapped to contract codes (section 8 of the spec). */
const NATIVE_ERROR_CODES: Record<string, PlayerErrorCode> = {
  ERROR_CODE_IO_NETWORK_CONNECTION_FAILED: 'network_unavailable',
  ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT: 'network_unavailable',
  ERROR_CODE_IO_FILE_NOT_FOUND: 'source_not_found',
  ERROR_CODE_IO_BAD_HTTP_STATUS: 'http_error',
  ERROR_CODE_IO_CLEARTEXT_NOT_PERMITTED: 'source_invalid',
  ERROR_CODE_IO_UNSPECIFIED: 'source_error',
  ERROR_CODE_PARSING_CONTAINER_MALFORMED: 'source_error',
  ERROR_CODE_PARSING_MANIFEST_MALFORMED: 'source_error',
  ERROR_CODE_PARSING_PACKET_UNSUPPORTED: 'source_error',
  ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED: 'unsupported_format',
  ERROR_CODE_PARSING_MANIFEST_UNSUPPORTED: 'unsupported_format',
  ERROR_CODE_DECODING_FORMAT_UNSUPPORTED: 'unsupported_format',
  ERROR_CODE_DECODING_FORMAT_EXCEEDS_CAPABILITIES: 'unsupported_format',
  ERROR_CODE_DECODER_INIT_FAILED: 'decode_failed',
  ERROR_CODE_DECODER_QUERY_FAILED: 'decode_failed',
  ERROR_CODE_DECODING_FAILED: 'decode_failed',
};

const TLS_ERROR_PATTERN =
  /SSLHandshakeException|SSLPeerUnverifiedException|CertificateException|CertPathValidator|CertPathBuilder/i;

function isPlayerErrorCode(value: string | undefined): value is PlayerErrorCode {
  return value !== undefined && PLAYER_ERROR_CODES.has(value);
}

function mapNativeErrorCode(
  code: string | undefined,
  message: string | undefined,
  tlsMode: 'validated' | 'pinned' | undefined,
): PlayerError {
  const text = message ?? '';
  if (isPlayerErrorCode(code)) {
    return { code, message: message ?? code };
  }
  if (TLS_ERROR_PATTERN.test(text)) {
    return {
      code: tlsMode === 'pinned' ? 'tls_pin_mismatch' : 'tls_certificate_invalid',
      message: text,
    };
  }
  if (code === 'PLAYER_BAD_SOURCE' || code === 'PLAYER_INSECURE_HEADERS') {
    return { code: 'source_invalid', message: message ?? code };
  }
  if (code === 'PLAYER_SET_SOURCE_FAILED') {
    return { code: 'source_error', message: message ?? code };
  }
  const mapped = code !== undefined ? NATIVE_ERROR_CODES[code] : undefined;
  if (mapped !== undefined) {
    return { code: mapped, message: message ?? code ?? mapped };
  }
  return { code: 'internal_error', message: message ?? code ?? 'Unknown player error' };
}

function validateSource(source: PlayerSource): string | null {
  if (typeof source.url !== 'string' || source.url.trim() === '') {
    return 'url is empty';
  }
  if (source.kind !== undefined && source.kind !== 'progressive' && source.kind !== 'hls') {
    return `unsupported source kind: ${String(source.kind)}`;
  }
  if (source.tls?.mode === 'pinned' && (source.tls.fingerprint ?? '').trim() === '') {
    return 'pinned tls requires fingerprint';
  }
  return null;
}

function clampStartPosition(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isFinite(value) || value < 0) return 0;
  return value;
}

function clampPosition(value: number, durationMs: number | null): number {
  const safe = Number.isFinite(value) ? Math.max(0, value) : 0;
  if (durationMs !== null && durationMs >= 0) return Math.min(safe, durationMs);
  return safe;
}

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
  // Incremented for each source and stop; a pending call of an older request
  // never touches the current run. sourceRequest is bumped before the first
  // await of setSource so a newer call can discard an older one.
  let sourceRequest = 0;
  const listeners = new Set<(event: PlayerEvent) => void>();
  let lastState: PlayerState = 'idle';
  let readySent = false;
  let terminalSent = false;
  let sessionActive = false;
  let destroyed = false;
  let backgrounded = AppState.currentState !== 'active';
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let lastPositionMs = 0;
  let lastDurationMs: number | null = null;
  let lastError: PlayerError | null = null;
  let sourceTlsMode: 'validated' | 'pinned' | undefined;
  let pendingPauseReason: 'user' | 'background' | 'audio-focus' | null = null;
  let pendingSeekMs: number | null = null;
  let playerVolume = 1;
  let pending: Promise<void> = Promise.resolve();

  function emit(event: PlayerEvent): void {
    for (const listener of Array.from(listeners)) {
      listener(event);
    }
  }

  function emitTerminal(reason: 'user' | 'close' | 'switch' | 'error'): void {
    if (terminalSent || !sessionActive) return;
    terminalSent = true;
    sessionActive = false;
    emit({
      type: 'stopped',
      sessionId,
      at: Date.now(),
      positionMs: lastPositionMs,
      durationMs: lastDurationMs,
      reason,
      ...(reason === 'error' && lastError !== null ? { error: lastError } : {}),
    });
  }

  function failWithError(error: PlayerError): void {
    lastError = error;
    lastState = 'error';
    emitTerminal('error');
  }

  function applyVolume(volume: number): void {
    native.setVolume(volume);
  }

  async function refreshPosition(emitEvent: boolean, request = sourceRequest): Promise<boolean> {
    const snap = await native.getSnapshot();
    if (destroyed || request !== sourceRequest) return false;
    lastPositionMs = snap.positionMs;
    lastDurationMs = normalizeDuration(snap.durationMs);
    if (emitEvent && readySent && !terminalSent) {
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

  function applyPendingSeek(): boolean {
    if (pendingSeekMs === null) return false;
    const target = clampPosition(pendingSeekMs, lastDurationMs);
    pendingSeekMs = null;
    native.seekTo(target);
    lastPositionMs = target;
    return true;
  }

  function emitPosition(at: number): void {
    emit({
      type: 'position',
      sessionId,
      at,
      positionMs: lastPositionMs,
      durationMs: lastDurationMs,
    });
  }

  function startPollTimer(): void {
    if (pollTimer !== null || destroyed) return;
    pollTimer = setInterval(() => {
      if (destroyed || terminalSent || lastState !== 'playing') return;
      void refreshPosition(true).catch(() => undefined);
    }, 2000);
  }

  const subscription = native.onPlayerEvent?.((payload) => {
    if (destroyed || terminalSent || payload.sessionId !== sessionId) return;
    const at = payload.at || Date.now();
    const payloadPosition = payload.positionMs ?? lastPositionMs;
    const durationMs = normalizeDuration(payload.durationMs);
    lastPositionMs = payloadPosition;
    lastDurationMs = durationMs;

    if (payload.type === 'error') {
      failWithError(mapNativeErrorCode(payload.errorCode, payload.errorMessage, sourceTlsMode));
      return;
    }
    if (payload.type !== 'state') return;

    const next = sanitizeState(payload.state);
    const previous = lastState;
    lastState = next;
    if (next === 'ready') {
      const appliedSeek = applyPendingSeek();
      if (!readySent) {
        readySent = true;
        emit({ type: 'ready', sessionId, at, durationMs: lastDurationMs });
      } else if (appliedSeek) {
        emitPosition(at);
      }
      return;
    }
    if (next === 'playing' && previous !== 'playing' && !terminalSent) {
      pendingPauseReason = null;
      if (!readySent) {
        readySent = true;
        emit({ type: 'ready', sessionId, at, durationMs: lastDurationMs });
      }
      applyPendingSeek();
      emit({ type: 'started', sessionId, at, positionMs: lastPositionMs, durationMs: lastDurationMs });
      return;
    }
    if (next === 'paused' && previous !== 'paused' && !terminalSent) {
      const hadPendingSeek = applyPendingSeek();
      if (!readySent) {
        readySent = true;
        emit({ type: 'ready', sessionId, at, durationMs: lastDurationMs });
      }
      if (hadPendingSeek) emitPosition(at);
      const reason =
        pendingPauseReason ??
        (payload.reason === 'audio-focus' || payload.reason === 'background'
          ? payload.reason
          : 'user');
      pendingPauseReason = null;
      emit({
        type: 'paused',
        sessionId,
        at,
        positionMs: lastPositionMs,
        durationMs: lastDurationMs,
        reason,
      });
      return;
    }
    if (next === 'ended' && previous !== 'ended' && !terminalSent) {
      terminalSent = true;
      sessionActive = false;
      pendingPauseReason = null;
      emit({
        type: 'ended',
        sessionId,
        at,
        positionMs: payloadPosition,
        durationMs: lastDurationMs ?? 0,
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
      if (lastState === 'error' && lastError !== null) {
        return {
          state: 'error',
          positionMs: lastPositionMs,
          durationMs: lastDurationMs,
          error: lastError,
        };
      }
      return {
        state: sanitizeState(snap.state),
        positionMs: snap.positionMs,
        durationMs: normalizeDuration(snap.durationMs),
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
      if (sessionActive && !terminalSent) {
        await refreshPosition(false).catch(() => undefined);
        if (destroyed || request !== sourceRequest) return;
        emitTerminal('switch');
        // A listener may have started a newer source switch synchronously.
        if (destroyed || request !== sourceRequest) return;
      }
      sessionId = newSessionId();
      terminalSent = false;
      readySent = false;
      sessionActive = true;
      lastState = 'loading';
      pendingPauseReason = null;
      pendingSeekMs = null;
      lastError = null;
      lastPositionMs = 0;
      lastDurationMs = null;
      sourceTlsMode = source.tls?.mode;

      const invalidReason = validateSource(source);
      if (invalidReason !== null) {
        native.releasePlayer();
        failWithError({ code: 'source_invalid', message: invalidReason });
        return;
      }
      // A pending stop of the previous source must run before the new one.
      await pending;
      if (destroyed || request !== sourceRequest) return;
      const kind = source.kind ?? 'progressive';
      let caps: Awaited<ReturnType<Spec['getCapabilities']>> | null = null;
      try {
        caps = await native.getCapabilities();
      } catch {
        caps = null;
      }
      if (destroyed || request !== sourceRequest) return;
      if (
        (kind === 'hls' && caps?.hls === false) ||
        (kind === 'progressive' && caps?.progressiveHttp === false)
      ) {
        native.releasePlayer();
        failWithError({ code: 'unsupported_format', message: `${kind} is not supported` });
        return;
      }
      const startPositionMs = clampStartPosition(source.startPositionMs);
      // One ordered native command: a backgrounded source opens paused, so it
      // never autoplays before the next pause request reaches the engine.
      const startPaused = backgrounded || pendingPauseReason !== null;
      try {
        await native.setSource(sessionId, {
          url: source.url,
          ...(source.kind !== undefined ? { kind: source.kind } : {}),
          ...(source.headers !== undefined ? { headers: source.headers } : {}),
          ...(source.tls?.mode !== undefined ? { tlsMode: source.tls.mode } : {}),
          ...(source.tls?.fingerprint !== undefined
            ? { pinFingerprint: source.tls.fingerprint }
            : {}),
          ...(source.subtitles !== undefined ? { subtitles: source.subtitles } : {}),
          ...(startPositionMs !== undefined ? { startPositionMs } : {}),
          ...(startPaused ? { startPaused: true } : {}),
          // Applied by the native side before autoplay, so a new player never
          // starts at full volume when the user set a lower value.
          volume: playerVolume,
        });
      } catch (caught) {
        if (destroyed || request !== sourceRequest) return;
        const err = caught as { code?: string; message?: string } | undefined;
        native.releasePlayer();
        failWithError(mapNativeErrorCode(err?.code, err?.message, sourceTlsMode));
        return;
      }
      if (destroyed || request !== sourceRequest) return;
      if (backgrounded || pendingPauseReason !== null) {
        pendingPauseReason = pendingPauseReason ?? 'background';
        native.pause(pendingPauseReason);
      }
      // Volume belongs to the player and survives a source switch.
      applyVolume(playerVolume);
      startPollTimer();
    },

    play(): void {
      if (destroyed || backgrounded) return;
      if (lastState === 'idle' || lastState === 'ended' || lastState === 'error') return;
      pendingPauseReason = null;
      native.play();
    },

    pause(): void {
      if (destroyed) return;
      if (lastState === 'idle' || lastState === 'ended' || lastState === 'error') return;
      pendingPauseReason = 'user';
      native.pause('user');
    },

    seekTo(positionMs: number): void {
      if (destroyed) return;
      if (lastState === 'idle' || lastState === 'ended' || lastState === 'error') return;
      const target = clampPosition(positionMs, lastDurationMs);
      if (lastState === 'loading') {
        pendingSeekMs = target;
        return;
      }
      native.seekTo(target);
      lastPositionMs = target;
      void refreshPosition(true).catch(() => undefined);
    },

    setVolume(volume: number): void {
      if (destroyed) return;
      if (Number.isNaN(volume)) return;
      playerVolume = Math.min(1, Math.max(0, volume));
      applyVolume(playerVolume);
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
      const request = sourceRequest;
      pending = pending
        .then(async () => {
          if (destroyed || request !== sourceRequest) return;
          await refreshPosition(false, request).catch(() => undefined);
          if (destroyed || request !== sourceRequest) return;
          emitTerminal(reason);
          lastState = 'idle';
          lastError = null;
          pendingSeekMs = null;
          native.releasePlayer();
        })
        .catch(() => undefined);
    },

    onEvent(listener: (event: PlayerEvent) => void): () => void {
      if (destroyed) return () => undefined;
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      emitTerminal('close');
      listeners.clear();
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      subscription?.remove();
      appStateSub.remove();
      playerVolume = 1;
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
