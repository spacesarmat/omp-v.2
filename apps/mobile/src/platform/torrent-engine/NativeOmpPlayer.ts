/**
 * TurboModule Codegen spec for the Android player adapter spike (ADR-038).
 *
 * Engine-neutral wire: no Media3 types cross this bridge. The JS Player API
 * (src/platform/player/) maps these payloads onto the contract types.
 */
import type { CodegenTypes, TurboModule } from 'react-native';
import { TurboModuleRegistry } from 'react-native';

export interface PlayerNativeHeader {
  name: string;
  value: string;
}

export interface PlayerNativeSubtitle {
  url: string;
  label: string;
  language: string;
  mimeType: string;
}

export interface PlayerNativeSource {
  url: string;
  kind?: string;
  headers?: PlayerNativeHeader[];
  tlsMode?: string;
  pinFingerprint?: string;
  subtitles?: PlayerNativeSubtitle[];
  startPositionMs?: number;
  /** Opens the source paused, without an autoplay step. */
  startPaused?: boolean;
  /** Initial player volume, applied before playback can start. */
  volume?: number;
}

export interface PlayerNativeSnapshot {
  state: string;
  positionMs: number;
  durationMs: number;
  errorCode?: string;
  errorMessage?: string;
}

export interface PlayerNativeTrack {
  id: string;
  kind: string;
  label: string;
  language?: string;
  selected: boolean;
}

export interface PlayerNativeEvent {
  type: string;
  sessionId: string;
  at: number;
  state?: string;
  positionMs?: number;
  durationMs?: number;
  reason?: string;
  errorCode?: string;
  errorMessage?: string;
}

export interface PlayerNativeCapabilities {
  platform: string;
  progressiveHttp: boolean;
  hls: boolean;
  audioTrackSelection: boolean;
  externalSubtitles: boolean;
  embeddedSubtitles: boolean;
  drm: boolean;
  backgroundAudio: boolean;
  pictureInPicture: boolean;
}

export interface PlayerNativeLaunchConfig {
  url?: string;
  subtitleUrl?: string;
  subtitleLabel?: string;
  subtitleLanguage?: string;
  subtitleMimeType?: string;
  tlsMode?: string;
  pinFingerprint?: string;
  scenario?: string;
}

export interface Spec extends TurboModule {
  getCapabilities(): Promise<PlayerNativeCapabilities>;
  getLaunchConfig(): Promise<PlayerNativeLaunchConfig>;
  setSource(sessionId: string, config: PlayerNativeSource): Promise<void>;
  play(): void;
  pause(reason: string): void;
  seekTo(positionMs: number): void;
  setVolume(volume: number): void;
  selectAudioTrack(trackId: string): void;
  selectTextTrack(trackId: string): void;
  getSnapshot(): Promise<PlayerNativeSnapshot>;
  getTracks(): Promise<PlayerNativeTrack[]>;
  releasePlayer(): void;
  onPlayerEvent?: CodegenTypes.EventEmitter<PlayerNativeEvent>;
}

export default TurboModuleRegistry.getEnforcing<Spec>('OmpPlayer');
