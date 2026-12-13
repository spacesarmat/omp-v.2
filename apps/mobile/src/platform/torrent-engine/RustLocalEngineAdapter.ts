/**
 * FFI adapter: the contract's `TorrentEngineAdapter` over the rust-local
 * TurboModule (plan Task 14, R14-9).
 *
 * ## Position in the stack
 *
 * ```
 * contract TorrentEngineAdapter  <-  THIS FILE (TS, async)
 *   -> NativeOmpTorrentEngine (TS Codegen spec, TurboModuleRegistry)
 *     -> OmpTorrentEngineModule (Kotlin, android/app; sync FFI delegation)
 *       -> libomp_ffi.so (UniFFI bindings -> omp-ffi / omp-engine)
 * ```
 *
 * The TS layer is async by nature of React Native (design lines 175-178);
 * the sync-first constraint applies to the FFI/Rust boundary only. The
 * TurboModule methods resolve immediately on the native side, so every
 * `await` here settles on the microtask queue without blocking.
 *
 * ## Error contract (R26)
 *
 * The Kotlin wrapper rejects promises with the contract's EngineErrorCode as
 * the rejection `code` and the FFI message as `.message` (RN's
 * `PromiseImpl.reject` map is copied onto the JS Error by the C++ JSI glue).
 * This adapter re-wraps every rejection as a [RustLocalEngineError] (an
 * EngineError shape: code/retryable/message) so that EngineManager's R26
 * normalization sees a contract-shaped rejection; anything unrecognised
 * becomes `{ code: 'unknown', retryable: true }`.
 *
 * The retryable mapping (decided in Task 14, documented here and in the
 * Task 14 report):
 *
 * | code             | retryable | rationale                          |
 * |------------------|-----------|------------------------------------|
 * | not_found        | false     | usage error; retrying cannot help  |
 * | invalid_input    | false     | usage error; retrying cannot help  |
 * | io_error         | true      | transient filesystem failure       |
 * | network_error    | true      | transient tracker/DHT failure      |
 * | engine_stopped   | true      | engine must be restarted, then retry |
 * | unknown          | true      | cannot rule out a transient cause  |
 *
 * ## u64 wire format (R14-8)
 *
 * u64 fields cross the bridge as strings (see the spec file header); the
 * converters below turn them back into `number` for the contract. Values
 * above 2^53 lose precision — a contract-level limit (the contract is
 * JS-native), not something the bridge can fix.
 */
import { deriveHealth, type EngineConfigTs, type TorrentEngineAdapter } from '@omp/engine-manager';
import type {
  AddTorrentRequest,
  EngineCapabilities,
  EngineError,
  EngineErrorCode,
  EngineHealth,
  EngineStatus,
  TorrentFile,
  TorrentStatus,
} from '@omp/torrent-engine-contracts';
import NativeOmpTorrentEngine, {
  type EngineStatus as SpecEngineStatus,
  type TorrentFile as SpecTorrentFile,
  type TorrentStatus as SpecTorrentStatus,
} from './NativeOmpTorrentEngine';

/**
 * The engine id this adapter registers under. Must stay in sync with
 * `EngineCapabilities.kind` ('rust-local') and the Rust backend's engine id;
 * matches the contract's EngineKind and the EngineId pattern
 * `^[a-z0-9]+(-[a-z0-9]+)*$` (isValidEngineId).
 */
const ENGINE_ID = 'rust-local';

/**
 * The contract's EngineErrorCode enum values (torrent-engine contract; the
 * Kotlin wrapper rejects with exactly these codes). Kept in sync with
 * @omp/torrent-engine-contracts.
 */
const ENGINE_ERROR_CODES: ReadonlySet<string> = new Set([
  'not_found',
  'invalid_input',
  'io_error',
  'network_error',
  'engine_stopped',
  'unknown',
]);

/**
 * Retryability per EngineErrorCode (R26; rationale in the file header).
 */
const RETRYABLE: Record<EngineErrorCode, boolean> = {
  not_found: false,
  invalid_input: false,
  io_error: true,
  network_error: true,
  engine_stopped: true,
  unknown: true,
};

/**
 * rust-local capabilities — mirrors
 * `contracts/torrent-engine/fixtures/valid/engine-capabilities.json`.
 *
 * The FFI surface (api.rs) exposes add/list/status only: remove/pause/
 * resume/stream are not part of the minimal contract (R-2), yet the
 * capabilities fixture declares them true for the production backend —
 * kept byte-identical to the fixture so the two never drift; revisit when
 * the contract surface grows.
 */
const CAPABILITIES: EngineCapabilities = Object.freeze({
  kind: 'rust-local',
  canAddTorrent: true,
  canRemove: true,
  canPauseResume: true,
  canStream: true,
  canSeed: true,
  requiresNetwork: false,
  maxConcurrentTorrents: 0, // 0 = unlimited (contract)
});

/**
 * EngineError-shaped rejection (R26): a single class for every failure the
 * adapter propagates, so EngineManager normalizes it unchanged and callers
 * can `instanceof`-check the origin.
 */
export class RustLocalEngineError extends Error implements EngineError {
  readonly code: EngineErrorCode;
  readonly retryable: boolean;

  constructor(code: EngineErrorCode, retryable: boolean, message: string) {
    super(message);
    this.name = 'RustLocalEngineError';
    this.code = code;
    this.retryable = retryable;
  }
}

/**
 * Normalizes a native rejection (or any unexpected throw) into an
 * [RustLocalEngineError]. Recognises the wrapper's contract codes (R26);
 * anything else becomes unknown/retryable.
 */
function normalizeNativeRejection(err: unknown): RustLocalEngineError {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code: unknown }).code;
    if (typeof code === 'string' && ENGINE_ERROR_CODES.has(code)) {
      const typed = code as EngineErrorCode;
      const rawMessage = (err as { message?: unknown }).message;
      const message =
        typeof rawMessage === 'string' && rawMessage.length > 0
          ? rawMessage
          : `rust-local engine failed: ${typed}`;
      return new RustLocalEngineError(typed, RETRYABLE[typed], message);
    }
  }
  return new RustLocalEngineError(
    'unknown',
    true,
    `rust-local engine failed: ${err instanceof Error ? err.message : String(err)}`,
  );
}

/** Spec TorrentFile -> contract TorrentFile (u64 sizeBytes: string -> number). */
function toContractTorrentFile(file: SpecTorrentFile): TorrentFile {
  return {
    index: file.index,
    path: file.path,
    sizeBytes: Number(file.sizeBytes),
    progress: file.progress,
  };
}

/** Spec TorrentStatus -> contract TorrentStatus (u64 fields: string -> number). */
function toContractTorrentStatus(status: SpecTorrentStatus): TorrentStatus {
  return {
    infoHash: status.infoHash,
    name: status.name,
    progress: status.progress,
    state: status.state,
    downloadRateBps: Number(status.downloadRateBps),
    uploadRateBps: Number(status.uploadRateBps),
    totalSizeBytes: Number(status.totalSizeBytes),
    progressBytes: Number(status.progressBytes),
    files: status.files.map(toContractTorrentFile),
  };
}

/** Spec EngineStatus -> contract EngineStatus (enums already lowercase wire strings). */
function toContractEngineStatus(status: SpecEngineStatus): EngineStatus {
  return { state: status.state, message: status.message };
}

/**
 * The rust-local engine adapter (production-v1 engine; design lines
 * 160-178). All methods are 1:1 delegations to the TurboModule; every
 * rejection is normalized to [RustLocalEngineError] (R26).
 */
export class RustLocalEngineAdapter implements TorrentEngineAdapter {
  readonly engineId = ENGINE_ID;

  async capabilities(): Promise<EngineCapabilities> {
    return CAPABILITIES;
  }

  /**
   * Health derived from the engine status (R27: EngineStatus.state is the
   * source of truth). EngineManager probes via getEngineStatus() directly;
   * this method serves other consumers (design lines 191-192).
   */
  async health(): Promise<EngineHealth> {
    const status = await this.getEngineStatus();
    return deriveHealth(status, this.engineId);
  }

  async initialize(config: EngineConfigTs): Promise<void> {
    try {
      await NativeOmpTorrentEngine.initialize({
        dataDir: config.dataDir,
        downloadsDir: config.downloadsDir,
      });
    } catch (err) {
      throw normalizeNativeRejection(err);
    }
  }

  async start(): Promise<void> {
    try {
      await NativeOmpTorrentEngine.start();
    } catch (err) {
      throw normalizeNativeRejection(err);
    }
  }

  async stop(): Promise<void> {
    try {
      await NativeOmpTorrentEngine.stop();
    } catch (err) {
      throw normalizeNativeRejection(err);
    }
  }

  /**
   * Adds a torrent; resolves with its info-hash (40 hex chars). The
   * contract and spec request shapes are identical (options.seedRatio is a
   * plain number on both sides — not a u64), so the request passes through.
   */
  async addTorrent(request: AddTorrentRequest): Promise<string> {
    try {
      return await NativeOmpTorrentEngine.addTorrent(request);
    } catch (err) {
      throw normalizeNativeRejection(err);
    }
  }

  async listTorrents(): Promise<TorrentStatus[]> {
    try {
      const statuses = await NativeOmpTorrentEngine.listTorrents();
      return statuses.map(toContractTorrentStatus);
    } catch (err) {
      throw normalizeNativeRejection(err);
    }
  }

  async getTorrentStatus(infoHash: string): Promise<TorrentStatus> {
    try {
      const status = await NativeOmpTorrentEngine.getTorrentStatus(infoHash);
      return toContractTorrentStatus(status);
    } catch (err) {
      throw normalizeNativeRejection(err);
    }
  }

  async getEngineStatus(): Promise<EngineStatus> {
    try {
      const status = await NativeOmpTorrentEngine.getEngineStatus();
      return toContractEngineStatus(status);
    } catch (err) {
      throw normalizeNativeRejection(err);
    }
  }

  /**
   * No-op: the FFI surface (api.rs) has no dispose — the engine is torn
   * down via stop(), and the native module's lifetime is managed by RN.
   * Kept because the contract interface requires it (R26 surface stability).
   */
  async dispose(): Promise<void> {
    // Intentionally empty — see KDoc.
  }
}
