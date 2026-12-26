/**
 * Composition root for the OMP mobile app engine stack (plan Task 14,
 * R14-10; design lines 246-247): wiring EngineManager + EventBus + the
 * rust-local FFI adapter + the event bridge in one place.
 *
 * ## What is wired here
 *
 * - [EventBus]: typed in-memory event bus (contract EventEnvelope schema).
 * - [EngineManager]: TOR-005 selection/fallback core; the rust-local
 *   adapter is registered as the only engine.
 * - [RustLocalEngineAdapter]: contract TorrentEngineAdapter over the
 *   TurboModule (see its file header for the error contract).
 * - Event bridge (createEventBridge): polling -> diff -> EventEnvelope
 *   publishing into the bus (design 3.3 variant A). Envelope ids come from
 *   the injected Hermes-compatible uuidV4 provider (KJ follow-up: Hermes
 *   lacks crypto.randomUUID; the core bridge stays platform-agnostic).
 *
 * ## Configuration decision (documented, owner-reviewable)
 *
 * production-v1 registers ONLY the rust-local engine (the network-torrserver
 * adapter does not exist yet), so the policy is `local-only` (design lines
 * 185-187: the second engine is never used; primary unavailable ->
 * EngineError). `fallbackEngine` keeps the schema-required value
 * 'network-torrserver' (a contract EngineKind) as the reserved slot for the
 * future TorrServer engine; under `local-only` it is never probed or
 * selected. Switching to `prefer-local` + registering the network engine is
 * the intended future change — no code here needs restructuring.
 *
 * ## Feature-off note (Task 15 smoke stage 1)
 *
 * The same adapter works against a feature-off libomp_ffi.so (StubEngine
 * backend): the TS surface is identical; only the packaged .so differs.
 * ENC-3B (rustls-platform-verifier init) is a feature-on concern — TODO in
 * OmpTorrentEngineModule.kt (Task 15).
 *
 * ## Not wired here (deliberately)
 *
 * - App.tsx is NOT touched (R14-10): device lifecycle wiring — when to call
 *   createAppEngine(), select(), initialize(), start() and
 *   eventBridge.start()/stop() — is Task 15.
 * - Diagnostics deps (logger/errorRecorder) are omitted: EngineManager and
 *   EventBus default to NOOP_LOGGER; wiring real diagnostics is a separate
 *   concern (carry (d): EngineManagerDeps re-export is available in
 *   @omp/engine-manager if needed).
 */
import { EngineManager, createEventBridge } from '@omp/engine-manager';
import { EventBus } from '@omp/event-bus';
import type {
  EngineHealth,
  EngineManagerConfig,
} from '@omp/torrent-engine-contracts';
import { RustLocalEngineAdapter } from '../platform/torrent-engine/RustLocalEngineAdapter';
import { uuidV4 } from '../platform/uuid';

/** production-v1 engine configuration (rationale in the file header). */
const ENGINE_MANAGER_CONFIG: EngineManagerConfig = {
  preferredEngine: 'rust-local',
  fallbackEngine: 'network-torrserver', // reserved; unused under local-only
  fallbackPolicy: 'local-only',
};

/**
 * The wired engine stack. Returned as a bundle (no module-level singleton):
 * the caller (Task 15 device wiring) decides when to construct it and when
 * to start the event bridge.
 */
export interface AppEngine {
  readonly eventBus: EventBus;
  readonly engineManager: EngineManager;
  readonly adapter: RustLocalEngineAdapter;
  readonly eventBridge: {
    start(): void;
    stop(): void;
    pollOnce(): Promise<void>;
  };
}

/**
 * Builds the full engine stack: bus -> manager -> rust-local adapter ->
 * event bridge. The adapter is registered but NOT selected/initialized
 * here — selection (EngineManager.select) and lifecycle (initialize/start)
 * are explicit caller decisions (Task 15).
 */
export function createAppEngine(): AppEngine {
  const eventBus = new EventBus();
  const engineManager = new EngineManager(ENGINE_MANAGER_CONFIG);
  const adapter = new RustLocalEngineAdapter();
  engineManager.register(adapter);
  const eventBridge = createEventBridge({
    engineId: adapter.engineId,
    adapter,
    eventBus,
    // KJ follow-up (PR #28 review): Hermes has no crypto.randomUUID (and
    // react-native 0.89 polyfills no WebCrypto global), so the composition
    // root injects the Hermes-compatible provider; the core package stays
    // independent of platform globals.
    uuidProvider: uuidV4,
  });
  return { eventBus, engineManager, adapter, eventBridge };
}

/**
 * The rust-local engine id (contract EngineKind; also the production-v1
 * preferredEngine key above). The screen's special «Локальный движок» row
 * (spec §5) addresses exactly this engine.
 */
const LOCAL_ENGINE_ID = 'rust-local';

/**
 * Interim engine directories (documented decision, mirrors the
 * device-smoke.ts fixed-path note): the app has no filesystem TurboModule
 * yet, and the engine config (EngineConfigTs) is supplied from JS, so the
 * engine writes into the app-private files dir (ADR-018 §8 dataDir). The
 * production wiring will pass the real app directories once a filesystem
 * module lands; iOS is out of this slice (the Android path is invalid
 * there — enable() then fails and the screen surfaces the error).
 */
const ENGINE_DATA_DIR = '/data/data/com.omp.mobile/files/torrserver';
const ENGINE_DOWNLOADS_DIR = `${ENGINE_DATA_DIR}/downloads`;

/**
 * Task 15 UI seam for the rust-local engine (spec §5, ADR-018 §9/§12):
 * health/status come from EngineManager (its in-process getEngineStatus
 * probe, NOT an HTTP /echo), and enable/disable/select are explicit user
 * actions only — the engine is never started automatically.
 */
export interface LocalEngineControl {
  /** EngineManager health for rust-local (cached probe; rejects with
   * EngineManagerError when the probe fails or the engine is absent). */
  health(): Promise<EngineHealth>;
  /** Toggle ON (explicit): initialize + start, then refresh the health
   * cache so the next health() probe sees the fresh state. */
  enable(): Promise<void>;
  /** Toggle OFF (explicit): stop, then refresh the health cache. */
  disable(): Promise<void>;
  /** Selection: EngineManager.select() — a FRESH probe under the
   * local-only policy; rejects when rust-local is not healthy. */
  select(): Promise<unknown>;
  /** Whether rust-local is the currently selected (active) engine. */
  isActive(): boolean;
}

/** Builds the screen-facing control over the wired engine stack. */
export function createLocalEngineControl(engine: AppEngine): LocalEngineControl {
  const { adapter, engineManager } = engine;
  return {
    health: () => engineManager.health(LOCAL_ENGINE_ID),
    async enable() {
      await adapter.initialize({
        dataDir: ENGINE_DATA_DIR,
        downloadsDir: ENGINE_DOWNLOADS_DIR,
      });
      await adapter.start();
      await engineManager.refresh();
    },
    async disable() {
      await adapter.stop();
      await engineManager.refresh();
    },
    select: () => engineManager.select(),
    isActive: () => engineManager.activeEngineId() === LOCAL_ENGINE_ID,
  };
}

/**
 * Local-engine state snapshot for the task 16 startup gate (spec §6 /
 * services/torrserverGate.ts LocalEngineState): enabled = rust-local is the
 * selected (active) engine; healthy = EngineManager health is 'healthy' (a
 * probe failure reads as not-healthy — worst case, same rule as select()).
 */
export interface LocalEngineStateSnapshot {
  enabled: boolean;
  healthy: boolean;
}

export async function readLocalEngineState(
  engine: AppEngine,
): Promise<LocalEngineStateSnapshot> {
  const enabled = engine.engineManager.activeEngineId() === LOCAL_ENGINE_ID;
  let healthy = false;
  try {
    healthy = (await engine.engineManager.health(LOCAL_ENGINE_ID)).status === 'healthy';
  } catch {
    healthy = false;
  }
  return { enabled, healthy };
}
