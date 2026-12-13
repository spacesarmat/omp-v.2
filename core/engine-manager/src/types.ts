export type {
  AddTorrentRequest,
  EngineCapabilities,
  EngineError,
  EngineEvent,
  EngineFallbackPolicy,
  EngineHealth,
  EngineHealthStatus,
  EngineKind,
  EngineManagerConfig,
  EngineStatus,
  TorrentStatus,
} from '@omp/torrent-engine-contracts';

import type {
  AddTorrentRequest,
  EngineCapabilities,
  EngineHealth,
  EngineStatus,
  TorrentStatus,
} from '@omp/torrent-engine-contracts';

/**
 * TS mirror of the FFI EngineConfig (data_dir/downloads_dir); the Task-14
 * FFI adapter maps it to the TurboModule spec.
 */
export interface EngineConfigTs {
  dataDir: string;
  downloadsDir: string;
}

/**
 * Async engine adapter interface (design lines 160-172). The TS layer is
 * async by nature of React Native; the sync-first constraint applies to the
 * FFI/Rust boundary, not to this interface.
 */
export interface TorrentEngineAdapter {
  readonly engineId: string;
  capabilities(): Promise<EngineCapabilities>;
  health(): Promise<EngineHealth>;
  initialize(config: EngineConfigTs): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
  addTorrent(request: AddTorrentRequest): Promise<string>; // infoHash
  listTorrents(): Promise<TorrentStatus[]>;
  getTorrentStatus(infoHash: string): Promise<TorrentStatus>;
  getEngineStatus(): Promise<EngineStatus>;
  dispose(): Promise<void>;
}

/**
 * Mirrors the Rust `is_engine_id` validation (models.rs): the EngineId
 * schema pattern `^[a-z0-9]+(-[a-z0-9]+)*$`.
 */
const ENGINE_ID_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export function isValidEngineId(id: string): boolean {
  return ENGINE_ID_PATTERN.test(id);
}

/**
 * Derives EngineHealth from EngineStatus (design lines 191-192:
 * EngineStatus.state is the source of truth for health).
 *
 * Mapping (R21): ready -> healthy; initializing -> degraded; stopped/error
 * -> unavailable. `message` is a pass-through of `status.message` in all
 * four states — EngineHealth.message is required-but-nullable per the
 * contract schema — so contract data is never lost.
 */
export function deriveHealth(
  status: EngineStatus,
  engineId: string,
): EngineHealth {
  switch (status.state) {
    case 'ready':
      return { engineId, status: 'healthy', message: status.message };
    case 'initializing':
      return { engineId, status: 'degraded', message: status.message };
    case 'stopped':
    case 'error':
      return { engineId, status: 'unavailable', message: status.message };
    default: {
      // Exhaustiveness guard: every EngineState case is handled above.
      const exhaustive: never = status.state;
      throw new Error(`unsupported engine state: ${String(exhaustive)}`);
    }
  }
}