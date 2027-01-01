/**
 * Engine-neutral Player API contract (ADR-038, player spike scope).
 * No engine types (Media3/ExoPlayer/AVPlayer) may appear here.
 */
export type PlayerState =
  | 'idle'
  | 'loading'
  | 'ready'
  | 'playing'
  | 'paused'
  | 'ended'
  | 'error';

export type PlayerErrorCode =
  | 'source_invalid'
  | 'source_not_found'
  | 'network_unavailable'
  | 'http_error'
  | 'tls_certificate_invalid'
  | 'tls_pin_mismatch'
  | 'unsupported_format'
  | 'decode_failed'
  | 'source_error'
  | 'internal_error';

export interface PlayerError {
  code: PlayerErrorCode;
  /** Diagnostics for logs, not for user-facing text. */
  message: string;
}

export interface PlayerCapabilities {
  platform: 'android' | 'ios' | 'unknown';
  progressiveHttp: boolean;
  hls: boolean;
  audioTrackSelection: boolean;
  externalSubtitles: boolean;
  embeddedSubtitles: boolean;
  drm: boolean;
  backgroundAudio: boolean;
  pictureInPicture: boolean;
}

export interface PlayerSubtitle {
  url: string;
  label: string;
  language: string;
  mimeType: string;
}

export interface PlayerSource {
  url: string;
  /** 'progressive' main path, 'hls' fallback. Defaults to 'progressive'. */
  kind?: 'progressive' | 'hls';
  headers?: Array<{ name: string; value: string }>;
  /** TLS trust variant A: validated by system or pinned by fingerprint. */
  tls?: { mode: 'validated' | 'pinned'; fingerprint?: string };
  subtitles?: PlayerSubtitle[];
  /** Resume position. Defaults to 0. */
  startPositionMs?: number;
}

export type PlayerEvent =
  | { type: 'ready'; sessionId: string; at: number; durationMs: number | null }
  | {
      type: 'started';
      sessionId: string;
      at: number;
      positionMs: number;
      durationMs: number | null;
    }
  | {
      type: 'paused';
      sessionId: string;
      at: number;
      positionMs: number;
      durationMs: number | null;
      reason: 'user' | 'background' | 'audio-focus';
    }
  | {
      type: 'position';
      sessionId: string;
      at: number;
      positionMs: number;
      durationMs: number | null;
    }
  | { type: 'ended'; sessionId: string; at: number; positionMs: number; durationMs: number }
  | {
      type: 'stopped';
      sessionId: string;
      at: number;
      positionMs: number;
      durationMs: number | null;
      reason: 'user' | 'close' | 'switch' | 'error';
      error?: PlayerError;
    };

export interface PlayerSnapshot {
  state: PlayerState;
  positionMs: number;
  durationMs: number | null;
  /** Present only when state is 'error'. */
  error?: PlayerError;
}

export interface PlayerTrack {
  id: string;
  kind: 'audio' | 'text';
  label: string;
  language?: string;
  selected: boolean;
}

export interface Player {
  getCapabilities(): Promise<PlayerCapabilities>;
  getSnapshot(): Promise<PlayerSnapshot>;
  getTracks(): Promise<PlayerTrack[]>;
  setSource(source: PlayerSource): Promise<void>;
  play(): void;
  pause(): void;
  seekTo(positionMs: number): void;
  /** 0..1, defaults to 1. */
  setVolume(volume: number): void;
  selectAudioTrack(trackId: string): void;
  selectTextTrack(trackId: string | null): void;
  stop(reason?: 'user' | 'close' | 'switch' | 'error'): void;
  onEvent(listener: (event: PlayerEvent) => void): () => void;
  destroy(): void;
}
