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
import type { EngineManagerConfig } from '@omp/torrent-engine-contracts';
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
