/**
 * TurboModule Codegen spec for the OMP local torrent engine (rust-local).
 *
 * This file is the Codegen input (RN 0.89, New Architecture): the Android
 * build turns it into the abstract `NativeOmpTorrentEngineSpec` Java class
 * that `OmpTorrentEngineModule` extends (plan Task 14, R14-8). The file
 * name must keep the `Native` prefix — RN codegen's file filter only
 * accepts `Native*` / `*NativeComponent` spec files, and the generated
 * class name is derived from the file name (`<name>Spec`). The TurboModule
 * registry name (`OmpTorrentEngine`, in the `getEnforcing` call below) is
 * independent of the file name.
 *
 * Wire-format rules (R14-8, design line 234):
 * - u64 fields cross the bridge as **string** (`downloadRateBps`,
 *   `uploadRateBps`, `totalSizeBytes`, `progressBytes`, `sizeBytes`): the RN
 *   bridge serialises numbers as IEEE-754 doubles and integers above 2^53
 *   lose precision silently; a string survives the boundary exactly. The TS
 *   FFI adapter converts string -> number to satisfy the contract's `number`
 *   fields (the contract itself is JS-native, so >2^53 is a contract-level
 *   limit, not something the bridge can fix).
 * - enums cross as **lowercase wire strings** matching the contract
 *   (`@omp/torrent-engine-contracts`): the Kotlin bindings expose UPPER_SNAKE
 *   enums, so the native wrapper bridges `READY` <-> `"ready"` etc.
 */
import type { TurboModule } from 'react-native';
import { TurboModuleRegistry } from 'react-native';

/** Engine lifecycle (contract `EngineState`). */
export type EngineState = 'stopped' | 'initializing' | 'ready' | 'error';

/** Torrent lifecycle (contract `TorrentState`). */
export type TorrentState =
  | 'queued'
  | 'metadata'
  | 'downloading'
  | 'seeding'
  | 'paused'
  | 'checking'
  | 'error'
  | 'removed';

/** FFI `EngineConfig` mirror (data_dir / downloads_dir). */
export interface EngineConfig {
  dataDir: string;
  downloadsDir: string;
}

/** FFI `AddTorrentOptions` mirror. */
export interface AddTorrentOptions {
  seedRatio: number;
  sequential: boolean;
  initialSeeding: boolean;
}

/** FFI `AddTorrentRequest` mirror. */
export interface AddTorrentRequest {
  infoHash?: string;
  uri: string;
  name: string;
  savePath: string;
  options: AddTorrentOptions;
}

/** FFI `TorrentFile` mirror; `sizeBytes` is u64 -> string (R14-8). */
export interface TorrentFile {
  index: number;
  path: string;
  sizeBytes: string;
  progress: number;
}

/** FFI `TorrentStatus` mirror; u64 fields are string (R14-8). */
export interface TorrentStatus {
  infoHash: string;
  name: string;
  progress: number;
  state: TorrentState;
  downloadRateBps: string;
  uploadRateBps: string;
  totalSizeBytes: string;
  progressBytes: string;
  files: TorrentFile[];
}

/** FFI `EngineStatus` mirror. */
export interface EngineStatus {
  state: EngineState;
  message: string | null;
}

export interface Spec extends TurboModule {
  /** Validates and stores the configuration; moves the engine to `initializing`. */
  initialize(config: EngineConfig): Promise<void>;
  /** Starts the engine (`initializing`/`stopped` -> `ready`). */
  start(): Promise<void>;
  /** Stops the engine (`ready` -> `stopped`). */
  stop(): Promise<void>;
  /** Adds a torrent; resolves with its info-hash. */
  addTorrent(request: AddTorrentRequest): Promise<string>;
  /** Lists all torrents. */
  listTorrents(): Promise<TorrentStatus[]>;
  /** Returns the status snapshot of one torrent by info-hash. */
  getTorrentStatus(infoHash: string): Promise<TorrentStatus>;
  /** Returns the engine status snapshot (never fails). */
  getEngineStatus(): Promise<EngineStatus>;
}

export default TurboModuleRegistry.getEnforcing<Spec>('OmpTorrentEngine');