import { describe, expect, it, vi } from 'vitest';
import { ErrorRecorder } from '@omp/diagnostics';
import type { Logger, OmpError } from '@omp/diagnostics';
import {
  validateEngineError,
  validateEngineManagerConfig,
} from '@omp/torrent-engine-contracts';
import type {
  EngineCapabilities,
  EngineErrorCode,
  EngineFallbackPolicy,
  EngineHealth,
  EngineKind,
  EngineManagerConfig,
  EngineStatus,
  TorrentStatus,
} from '@omp/torrent-engine-contracts';
import { EngineManager, EngineManagerError } from './engine-manager.js';
import { deriveHealth } from './types.js';
import type { TorrentEngineAdapter } from './types.js';

const NETWORK_ID = 'network-torrserver';
const LOCAL_ID = 'rust-local';

/**
 * Configs per fallback policy (ruling R24): primary = config.preferredEngine,
 * fallback = config.fallbackEngine, in ALL four policies. The contract does
 * NOT enforce kind/policy consistency (Rust models.rs validate() and ajv
 * check pattern+enum only), so the manager performs no kind check.
 */
const CONFIGS: Record<EngineFallbackPolicy, EngineManagerConfig> = {
  'prefer-network': {
    preferredEngine: NETWORK_ID,
    fallbackEngine: LOCAL_ID,
    fallbackPolicy: 'prefer-network',
  },
  'network-only': {
    preferredEngine: NETWORK_ID,
    fallbackEngine: LOCAL_ID,
    fallbackPolicy: 'network-only',
  },
  'prefer-local': {
    preferredEngine: LOCAL_ID,
    fallbackEngine: NETWORK_ID,
    fallbackPolicy: 'prefer-local',
  },
  'local-only': {
    preferredEngine: LOCAL_ID,
    fallbackEngine: NETWORK_ID,
    fallbackPolicy: 'local-only',
  },
};

const POLICIES: EngineFallbackPolicy[] = [
  'prefer-network',
  'network-only',
  'prefer-local',
  'local-only',
];

interface LogEntry {
  scope: string;
  message: string;
  error?: OmpError;
  context?: Record<string, unknown>;
}

/** Capturing fake Logger mirroring the diagnostics Logger contract. */
function createCapturingLogger(): { logger: Logger; entries: LogEntry[] } {
  const entries: LogEntry[] = [];
  const logger: Logger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: (scope, message, error, context) => {
      entries.push({ scope, message, error, context });
    },
  };
  return { logger, entries };
}

/**
 * R26: every select()/health() rejection must be an EngineManagerError whose
 * payload satisfies the contract EngineError schema. EngineManagerError is a
 * class instance and the contracts validator only accepts plain objects
 * (validate.ts isPlainObject boundary guard), so the payload is projected
 * onto a plain object before validation.
 */
function expectEngineError(
  rejected: unknown,
  expected?: { code?: EngineErrorCode; retryable?: boolean },
): EngineManagerError {
  expect(rejected).toBeInstanceOf(EngineManagerError);
  expect(rejected).toBeInstanceOf(Error);
  const error = rejected as EngineManagerError;
  const result = validateEngineError({
    code: error.code,
    retryable: error.retryable,
    message: error.message,
  });
  expect(result.valid).toBe(true);
  if (expected?.code !== undefined) expect(error.code).toBe(expected.code);
  if (expected?.retryable !== undefined) {
    expect(error.retryable).toBe(expected.retryable);
  }
  return error;
}

/** Awaits a promise expecting rejection; returns the rejection value. */
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (err: unknown) => err,
  );
}

/**
 * Test-local fake engine implementing the full TorrentEngineAdapter contract
 * (design lines 194-197: the network adapter is NOT implemented in Phase 5,
 * so both engines are faked). getEngineStatus is programmable (status or
 * rejection); health() derives consistently from the same status, though the
 * manager must never call it (R28: probe source is getEngineStatus).
 */
class FakeEngine implements TorrentEngineAdapter {
  readonly engineId: string;
  readonly kind: EngineKind;
  #status: EngineStatus = { state: 'ready', message: null };
  #rejection: { has: boolean; value: unknown } = {
    has: false,
    value: undefined,
  };
  /**
   * KG (PR #28 review): optional manual gate for getEngineStatus — the probe
   * stays pending until release()/reject() is called, so a test can interleave
   * unregister()/register() with an in-flight probe (registration-generation
   * scenarios).
   */
  #gated: {
    has: boolean;
    release?: (status: EngineStatus) => void;
    reject?: (reason: unknown) => void;
  } = { has: false };
  #gatedPromise: Promise<EngineStatus> | null = null;

  readonly getEngineStatus = vi.fn((): Promise<EngineStatus> => {
    if (this.#gated.has && this.#gatedPromise !== null) {
      return this.#gatedPromise;
    }
    if (this.#rejection.has) return Promise.reject(this.#rejection.value);
    return Promise.resolve(this.#status);
  });

  readonly health = vi.fn((): Promise<EngineHealth> =>
    Promise.resolve(deriveHealth(this.#status, this.engineId)),
  );

  readonly capabilities = vi.fn((): Promise<EngineCapabilities> =>
    Promise.resolve({
      kind: this.kind,
      canAddTorrent: true,
      canRemove: true,
      canPauseResume: true,
      canStream: this.kind === 'network-torrserver',
      canSeed: true,
      requiresNetwork: this.kind === 'network-torrserver',
      maxConcurrentTorrents: 10,
    }),
  );

  readonly initialize = vi.fn((): Promise<void> => Promise.resolve());
  readonly start = vi.fn((): Promise<void> => Promise.resolve());
  readonly stop = vi.fn((): Promise<void> => Promise.resolve());
  readonly addTorrent = vi.fn((): Promise<string> =>
    Promise.resolve('0'.repeat(40)),
  );
  readonly listTorrents = vi.fn((): Promise<TorrentStatus[]> =>
    Promise.resolve([]),
  );
  readonly getTorrentStatus = vi.fn((): Promise<TorrentStatus> =>
    Promise.reject(new Error('getTorrentStatus is not used by EngineManager')),
  );
  readonly dispose = vi.fn((): Promise<void> => Promise.resolve());

  constructor(engineId: string, kind: EngineKind) {
    this.engineId = engineId;
    this.kind = kind;
  }

  setStatus(status: EngineStatus): void {
    this.#status = status;
  }

  setProbeRejection(value: unknown): void {
    this.#rejection = { has: true, value };
  }

  clearProbeRejection(): void {
    this.#rejection = { has: false, value: undefined };
  }

  /**
   * KG: holds the NEXT getEngineStatus probe pending until the returned
   * handle is released (resolve) or rejected. Subsequent probes after
   * clearGate() behave normally again.
   */
  gateProbe(): {
    release: (status: EngineStatus) => void;
    reject: (reason: unknown) => void;
  } {
    let release!: (status: EngineStatus) => void;
    let rejectFn!: (reason: unknown) => void;
    this.#gatedPromise = new Promise<EngineStatus>((resolve, reject) => {
      release = resolve;
      rejectFn = reject;
    });
    this.#gated = { has: true, release, reject: rejectFn };
    return { release, reject: rejectFn };
  }

  clearGate(): void {
    this.#gated = { has: false };
    this.#gatedPromise = null;
  }
}

/** Both canonical engines registered under the given policy's config. */
function setup(
  policy: EngineFallbackPolicy,
  deps?: { logger?: Logger; errorRecorder?: ErrorRecorder },
) {
  const network = new FakeEngine(NETWORK_ID, 'network-torrserver');
  const local = new FakeEngine(LOCAL_ID, 'rust-local');
  const manager = new EngineManager(CONFIGS[policy], deps);
  manager.register(network);
  manager.register(local);
  return { manager, network, local };
}

function primaryOf(policy: EngineFallbackPolicy): 'network' | 'local' {
  return CONFIGS[policy].preferredEngine === NETWORK_ID ? 'network' : 'local';
}

describe('EngineManager.select() — TOR-005 matrix (R24)', () => {
  const HEALTH_CASES: Array<{ label: string; state: EngineStatus['state'] }> =
    [
      { label: 'healthy', state: 'ready' },
      { label: 'degraded', state: 'initializing' },
      { label: 'unavailable', state: 'stopped' },
    ];

  for (const policy of POLICIES) {
    const prefer =
      policy === 'prefer-network' || policy === 'prefer-local';
    for (const { label, state } of HEALTH_CASES) {
      const expected =
        label === 'healthy'
          ? 'primary selected'
          : prefer
            ? 'fallback selected (no fallback probe)'
            : 'EngineError, fallback unused';
      it(`${policy}: ${label} primary -> ${expected}`, async () => {
        const { manager, network, local } = setup(policy);
        const primary = primaryOf(policy) === 'network' ? network : local;
        const fallback = primaryOf(policy) === 'network' ? local : network;
        primary.setStatus({ state, message: null });

        if (label === 'healthy') {
          // All policies: healthy primary -> primary selected.
          const selected = await manager.select();
          expect(selected.engineId).toBe(primary.engineId);
          expect(manager.activeEngineId()).toBe(primary.engineId);
          // R28: the probe source is getEngineStatus, never adapter.health().
          expect(primary.health).not.toHaveBeenCalled();
          expect(fallback.getEngineStatus).not.toHaveBeenCalled();
          return;
        }

        if (prefer) {
          // R24: degraded/unavailable -> fallback IF registered; the fallback
          // is selected WITHOUT a health probe (design «если зарегистрирован»).
          const selected = await manager.select();
          expect(selected.engineId).toBe(fallback.engineId);
          expect(manager.activeEngineId()).toBe(fallback.engineId);
          expect(fallback.getEngineStatus).not.toHaveBeenCalled();
          expect(fallback.health).not.toHaveBeenCalled();
          return;
        }

        // *-only: the fallback is NEVER used, even if registered (requirement 2).
        const rejected = await rejectionOf(manager.select());
        const error = expectEngineError(rejected, {
          code: state === 'stopped' ? 'engine_stopped' : 'unknown',
          retryable: true,
        });
        expect(error.message).toContain(policy);
        expect(error.message).toContain(primary.engineId);
        expect(error.message).toContain(fallback.engineId);
        expect(fallback.getEngineStatus).not.toHaveBeenCalled();
        expect(manager.activeEngineId()).toBeNull();
      });
    }
  }

  // R24: the manager performs NO kind check — selection follows the config
  // ids unconditionally, even when the policy name and the preferred engine's
  // kind disagree (the contract validates pattern+enum only).
  it('no kind check: prefer-network with a LOCAL preferred engine selects the config preferredEngine', async () => {
    const manager = new EngineManager({
      preferredEngine: LOCAL_ID,
      fallbackEngine: NETWORK_ID,
      fallbackPolicy: 'prefer-network',
    });
    const network = new FakeEngine(NETWORK_ID, 'network-torrserver');
    const local = new FakeEngine(LOCAL_ID, 'rust-local');
    manager.register(network);
    manager.register(local);

    const selected = await manager.select();
    expect(selected.engineId).toBe(LOCAL_ID);
    expect(manager.activeEngineId()).toBe(LOCAL_ID);
    // The healthy primary short-circuits; the mismatched-kind fallback is untouched.
    expect(network.getEngineStatus).not.toHaveBeenCalled();
  });

  it('no kind check on the error-free path: network-only with a LOCAL preferred engine, healthy -> local selected', async () => {
    const manager = new EngineManager({
      preferredEngine: LOCAL_ID,
      fallbackEngine: NETWORK_ID,
      fallbackPolicy: 'network-only',
    });
    const network = new FakeEngine(NETWORK_ID, 'network-torrserver');
    const local = new FakeEngine(LOCAL_ID, 'rust-local');
    manager.register(network);
    manager.register(local);

    const selected = await manager.select();
    expect(selected.engineId).toBe(LOCAL_ID);
    expect(manager.activeEngineId()).toBe(LOCAL_ID);
    expect(network.getEngineStatus).not.toHaveBeenCalled();
  });
});

describe('EngineManager.select() — prefer-* without a registered fallback', () => {
  it.each([
    { state: 'stopped' as const, code: 'engine_stopped' as const },
    { state: 'error' as const, code: 'unknown' as const },
    { state: 'initializing' as const, code: 'unknown' as const },
  ])(
    'primary state $state, no fallback -> $code, retryable',
    async ({ state, code }) => {
      const { manager, network } = setup('prefer-network');
      manager.unregister(LOCAL_ID); // no fallback registered
      network.setStatus({ state, message: 'boom' });

      const rejected = await rejectionOf(manager.select());
      const error = expectEngineError(rejected, { code, retryable: true });
      // Message names the policy, both engine ids and the reason.
      expect(error.message).toContain('prefer-network');
      expect(error.message).toContain(NETWORK_ID);
      expect(error.message).toContain(LOCAL_ID);
      expect(manager.activeEngineId()).toBeNull();
    },
  );
});

describe('EngineManager.select() — unregistered primary (R24)', () => {
  it('prefer-network: primary unregistered -> fallback selected', async () => {
    const { manager, network, local } = setup('prefer-network');
    manager.unregister(NETWORK_ID);

    const selected = await manager.select();
    expect(selected.engineId).toBe(LOCAL_ID);
    expect(manager.activeEngineId()).toBe(LOCAL_ID);
    // An unregistered primary cannot be probed; the fallback is not probed.
    expect(network.getEngineStatus).not.toHaveBeenCalled();
    expect(local.getEngineStatus).not.toHaveBeenCalled();
  });

  it('network-only: primary unregistered -> EngineError unknown/retryable', async () => {
    const { manager, network } = setup('network-only');
    manager.unregister(NETWORK_ID);

    const rejected = await rejectionOf(manager.select());
    const error = expectEngineError(rejected, {
      code: 'unknown',
      retryable: true,
    });
    expect(error.message).toContain('network-only');
    expect(error.message).toContain(NETWORK_ID);
    expect(network.getEngineStatus).not.toHaveBeenCalled();
    expect(manager.activeEngineId()).toBeNull();
  });
});

describe('EngineManager.select() — probe rejection handling (R24/R26)', () => {
  it('prefer-network: primary probe rejects -> fallback selected, failure recorded', async () => {
    const { logger, entries } = createCapturingLogger();
    const recorder = new ErrorRecorder();
    const { manager, network, local } = setup('prefer-network', {
      logger,
      errorRecorder: recorder,
    });
    network.setProbeRejection(new Error('status probe exploded'));

    const selected = await manager.select();
    expect(selected.engineId).toBe(LOCAL_ID);
    expect(local.getEngineStatus).not.toHaveBeenCalled();
    // The probe rejection is an operational failure: recorded even though
    // selection succeeded via the fallback.
    expect(entries.length).toBeGreaterThan(0);
    expect(entries[0]?.scope).toBe('engine-manager');
    expect(recorder.items.length).toBeGreaterThan(0);
    expect(recorder.items[0]?.code).toBe('unknown'); // plain Error -> wrapped
    expect(recorder.items[0]?.message).toContain('status probe exploded');
  });

  it('network-only: primary probe rejects -> EngineError unknown/retryable, recorded', async () => {
    const { logger, entries } = createCapturingLogger();
    const { manager, network } = setup('network-only', { logger });
    network.setProbeRejection(new Error('offline'));

    const rejected = await rejectionOf(manager.select());
    const error = expectEngineError(rejected, {
      code: 'unknown',
      retryable: true,
    });
    expect(error.message).toContain('network-only');
    expect(entries.length).toBeGreaterThan(0);
    expect(manager.activeEngineId()).toBeNull();
  });

  it('EngineError-shaped probe rejection: selection code stays R24, recorded code passes through (R26)', async () => {
    const recorder = new ErrorRecorder();
    const { manager, network } = setup('network-only', {
      errorRecorder: recorder,
    });
    network.setProbeRejection({
      code: 'io_error',
      retryable: false,
      message: 'disk unreadable',
    });

    const rejected = await rejectionOf(manager.select());
    // R24: selection failures never pass adapter codes through — a probe
    // rejection is 'unknown'/retryable at the selection boundary.
    expectEngineError(rejected, { code: 'unknown', retryable: true });
    // R26: the normalized (pass-through) code reaches the diagnostics.
    expect(recorder.items[0]?.code).toBe('io_error');
    expect(recorder.items[0]?.message).toContain('disk unreadable');
  });
});

describe('EngineManager.register()', () => {
  it('throws a plain Error on duplicate engineId (R25)', () => {
    const { manager, network } = setup('prefer-network');
    expect(() => manager.register(network)).toThrow(
      /duplicate engineId: network-torrserver/,
    );
  });

  it('throws a plain Error on invalid engineId (R25)', () => {
    const manager = new EngineManager(CONFIGS['prefer-network']);
    const bad = new FakeEngine('UPPER', 'rust-local');
    expect(() => manager.register(bad)).toThrow(/invalid engineId: UPPER/);
  });
});

describe('EngineManager constructor — config validation (R25)', () => {
  it('throws with the validator errors joined by "; " on an invalid engine id', () => {
    const bad: EngineManagerConfig = {
      preferredEngine: 'UPPER',
      fallbackEngine: LOCAL_ID,
      fallbackPolicy: 'prefer-network',
    };
    const validation = validateEngineManagerConfig(bad);
    expect(validation.valid).toBe(false);
    if (validation.valid) throw new Error('unreachable');
    // The thrown message is exactly the validator's errors array joined.
    expect(() => new EngineManager(bad)).toThrow(validation.errors.join('; '));
    expect(() => new EngineManager(bad)).toThrow(/must match pattern/);
  });

  it('throws on an unknown fallback policy', () => {
    const bad = {
      preferredEngine: NETWORK_ID,
      fallbackEngine: LOCAL_ID,
      fallbackPolicy: 'prefer-whatever',
    } as unknown as EngineManagerConfig;
    expect(() => new EngineManager(bad)).toThrow(
      /must be equal to one of the allowed values/,
    );
  });

  it('accepts a valid config', () => {
    expect(() => new EngineManager(CONFIGS['prefer-network'])).not.toThrow();
  });
});

describe('EngineManager.unregister()', () => {
  it('unregistering the active engine clears activeEngineId and fails over (R25)', async () => {
    const { manager, network } = setup('prefer-network');
    const selected = await manager.select();
    expect(selected.engineId).toBe(NETWORK_ID);
    expect(manager.activeEngineId()).toBe(NETWORK_ID);

    manager.unregister(NETWORK_ID);
    expect(manager.activeEngineId()).toBeNull();

    // Next select() re-runs selection: primary gone -> fallback (failover).
    const next = await manager.select();
    expect(next.engineId).toBe(LOCAL_ID);
    expect(network.getEngineStatus).toHaveBeenCalledTimes(1); // never probed again
  });

  it('unregistering an unknown id is a no-op (idempotent, R25)', () => {
    const { manager } = setup('prefer-network');
    expect(() => manager.unregister('does-not-exist')).not.toThrow();
    expect(() => manager.unregister(NETWORK_ID)).not.toThrow();
    expect(() => manager.unregister(NETWORK_ID)).not.toThrow();
  });

  it('deletes the health-cache entry of the unregistered engine (R25)', async () => {
    const { manager, network } = setup('prefer-network');
    await manager.select(); // caches the network health
    manager.unregister(NETWORK_ID);

    // Cache entry gone + engine gone -> not_found, not a stale cache hit.
    const rejected = await rejectionOf(manager.health(NETWORK_ID));
    expectEngineError(rejected, { code: 'not_found', retryable: false });
    expect(network.getEngineStatus).toHaveBeenCalledTimes(1);
  });
});

describe('EngineManager.health()', () => {
  it('serves the cached health after select() without re-probing (R27)', async () => {
    const { manager, network } = setup('prefer-network');
    await manager.select(); // probes + caches the primary health

    const health = await manager.health(NETWORK_ID);
    expect(health).toEqual({
      engineId: NETWORK_ID,
      status: 'healthy',
      message: null,
    });
    expect(network.getEngineStatus).toHaveBeenCalledTimes(1); // cache hit
  });

  it('reflects a state change after refresh() (R27)', async () => {
    const { manager, network } = setup('prefer-network');
    await manager.select();
    network.setStatus({ state: 'initializing', message: 'warming up' });

    await manager.refresh();
    const health = await manager.health(NETWORK_ID);
    expect(health.status).toBe('degraded');
    expect(health.message).toBe('warming up');
    expect(network.getEngineStatus).toHaveBeenCalledTimes(2); // select + refresh
  });

  it('health() without argument returns the active engine health (R27)', async () => {
    const { manager, network, local } = setup('prefer-local');
    await manager.select(); // primary = rust-local

    const health = await manager.health();
    expect(health.engineId).toBe(LOCAL_ID);
    expect(local.getEngineStatus).toHaveBeenCalledTimes(1); // cache hit
    expect(network.getEngineStatus).not.toHaveBeenCalled();
  });

  it('health() with no active engine rejects not_found, non-retryable (R27)', async () => {
    const { manager } = setup('prefer-network');
    const rejected = await rejectionOf(manager.health());
    expectEngineError(rejected, { code: 'not_found', retryable: false });
  });

  it('health(unknown id) rejects not_found, non-retryable (R27)', async () => {
    const { manager } = setup('prefer-network');
    const rejected = await rejectionOf(manager.health('ghost-engine'));
    expectEngineError(rejected, { code: 'not_found', retryable: false });
  });

  it('probes fresh on cache miss and caches the result (R27)', async () => {
    const { manager, local } = setup('prefer-network');
    local.setStatus({ state: 'error', message: 'crashed' });

    const health = await manager.health(LOCAL_ID); // no select() yet -> probe
    expect(health).toEqual({
      engineId: LOCAL_ID,
      status: 'unavailable',
      message: 'crashed',
    });
    expect(local.getEngineStatus).toHaveBeenCalledTimes(1);

    const again = await manager.health(LOCAL_ID); // cache hit
    expect(again).toEqual(health);
    expect(local.getEngineStatus).toHaveBeenCalledTimes(1);
  });

  it('probe rejection rejects with the normalized EngineError, pass-through code (R26)', async () => {
    const { logger, entries } = createCapturingLogger();
    const recorder = new ErrorRecorder();
    const { manager, network } = setup('prefer-network', {
      logger,
      errorRecorder: recorder,
    });
    network.setProbeRejection({
      code: 'io_error',
      retryable: false,
      message: 'disk unreadable',
    });

    const rejected = await rejectionOf(manager.health(NETWORK_ID));
    const error = expectEngineError(rejected, {
      code: 'io_error',
      retryable: false,
    });
    expect(error.message).toBe('disk unreadable');
    expect(entries.length).toBeGreaterThan(0);
    expect(entries[0]?.scope).toBe('engine-manager');
    expect(recorder.items[0]?.code).toBe('io_error');
  });

  // The health() JSDoc documents that not_found rejections are usage errors,
  // not operational failures, so they are deliberately NOT recorded. Pin it:
  // a capturing logger + a real ErrorRecorder must observe ZERO entries.
  it('not_found rejections (no active engine / unknown id) are NOT recorded in diagnostics', async () => {
    const { logger, entries } = createCapturingLogger();
    const recorder = new ErrorRecorder();
    const { manager } = setup('prefer-network', {
      logger,
      errorRecorder: recorder,
    });

    const noActive = await rejectionOf(manager.health());
    expectEngineError(noActive, { code: 'not_found', retryable: false });
    expect(recorder.items).toHaveLength(0);
    expect(entries).toHaveLength(0);

    const unknownId = await rejectionOf(manager.health('ghost-engine'));
    expectEngineError(unknownId, { code: 'not_found', retryable: false });
    expect(recorder.items).toHaveLength(0);
    expect(entries).toHaveLength(0);
  });
});

describe('EngineManager.refresh()', () => {
  it('is best-effort: a rejecting adapter resolves refresh, deletes its cache entry, updates the other (R27)', async () => {
    const { logger, entries } = createCapturingLogger();
    const recorder = new ErrorRecorder();
    const { manager, network, local } = setup('prefer-network', {
      logger,
      errorRecorder: recorder,
    });
    await manager.select(); // network cached healthy (probe #1)
    local.setStatus({ state: 'initializing', message: 'warming up' });
    network.setProbeRejection(new Error('status endpoint offline'));

    await expect(manager.refresh()).resolves.toBeUndefined();

    // Failed engine: recorded (plain Error -> unknown) + cache entry deleted.
    expect(entries.length).toBeGreaterThan(0);
    expect(entries[0]?.scope).toBe('engine-manager');
    expect(recorder.items.length).toBeGreaterThan(0);
    expect(recorder.items[0]?.code).toBe('unknown');
    expect(recorder.items[0]?.message).toContain('status endpoint offline');

    // Other engine: entry updated by the refresh probe (cache hit, no re-probe).
    const localHealth = await manager.health(LOCAL_ID);
    expect(localHealth.status).toBe('degraded');
    expect(localHealth.message).toBe('warming up');
    expect(local.getEngineStatus).toHaveBeenCalledTimes(1); // only the refresh probe

    // Failed engine: re-probes (cache deleted) and rejects again.
    const rejected = await rejectionOf(manager.health(NETWORK_ID));
    expectEngineError(rejected, { code: 'unknown', retryable: true });
    expect(network.getEngineStatus).toHaveBeenCalledTimes(3); // select + refresh + re-probe
  });

  it('probes every registered engine, including the fallback (R27)', async () => {
    const { manager, network, local } = setup('prefer-network');
    await manager.refresh();
    expect(network.getEngineStatus).toHaveBeenCalledTimes(1);
    expect(local.getEngineStatus).toHaveBeenCalledTimes(1);
  });

  it('resolves normally with no engines registered', async () => {
    const manager = new EngineManager(CONFIGS['prefer-network']);
    await expect(manager.refresh()).resolves.toBeUndefined();
  });
});

describe('EngineManager — registration generation (KG, PR #28 review)', () => {
  it('a probe in flight during unregister() does NOT restore the health-cache entry', async () => {
    const { manager, local } = setup('local-only');
    const gate = local.gateProbe();

    // health() probes synchronously up to the gated getEngineStatus.
    const probe = manager.health(LOCAL_ID);
    expect(local.getEngineStatus).toHaveBeenCalledTimes(1);

    manager.unregister(LOCAL_ID);
    gate.release({ state: 'ready', message: null });

    // The in-flight probe completes (its value was computed for the adapter
    // that WAS registered at call time) — but the result is stale: the cache
    // write is skipped.
    await expect(probe).resolves.toMatchObject({
      engineId: LOCAL_ID,
      status: 'healthy',
    });

    // A later health() must NOT succeed for the unregistered engine: the
    // stale probe did not restore the cache entry, and the adapter is gone.
    const rejected = await rejectionOf(manager.health(LOCAL_ID));
    expectEngineError(rejected, { code: 'not_found', retryable: false });
  });

  it('unregistering the primary during an in-flight probe does NOT commit it as active (fallback wins)', async () => {
    const { manager, network, local } = setup('prefer-network');
    const gate = network.gateProbe();

    const selection = manager.select();
    expect(network.getEngineStatus).toHaveBeenCalledTimes(1);

    manager.unregister(NETWORK_ID);
    gate.release({ state: 'ready', message: null });

    // The stale probe completion is discarded: the removed adapter is NOT
    // restored as active; the still-registered fallback is selected instead.
    const selected = await selection;
    expect(selected.engineId).toBe(LOCAL_ID);
    expect(manager.activeEngineId()).toBe(LOCAL_ID);
    expect(local.getEngineStatus).toHaveBeenCalledTimes(0); // fallback: no probe
  });

  it('replacing an engine id during an in-flight probe discards the stale completion (no selection commit, no cache write)', async () => {
    const { manager, network } = setup('prefer-network');
    const gate = network.gateProbe();

    const selection = manager.select();
    expect(network.getEngineStatus).toHaveBeenCalledTimes(1);

    // Replace the registration while the probe is in flight: the old adapter
    // is unregistered, a NEW adapter takes the same id (error state).
    manager.unregister(NETWORK_ID);
    const replacement = new FakeEngine(NETWORK_ID, 'network-torrserver');
    replacement.setStatus({ state: 'error', message: 'broken replacement' });
    manager.register(replacement);

    gate.release({ state: 'ready', message: null });

    // The stale (old-adapter) probe is discarded: the primary is treated as
    // unavailable; the fallback (local) is selected, NOT the old adapter.
    const selected = await selection;
    expect(selected.engineId).toBe(LOCAL_ID);

    // health(NETWORK_ID) probes the REPLACEMENT fresh (no stale cache entry
    // from the old adapter): 'error' -> unavailable, not the stale 'healthy'.
    const health = await manager.health(NETWORK_ID);
    expect(health.status).toBe('unavailable');
    expect(replacement.getEngineStatus).toHaveBeenCalledTimes(1);
  });

  it('a refresh failure for a replaced registration does NOT delete the new cache entry', async () => {
    const { manager, network } = setup('prefer-network');
    const gate = network.gateProbe();

    // refresh() snapshots the adapters; the old network probe stays pending.
    const refresh = manager.refresh();
    expect(network.getEngineStatus).toHaveBeenCalledTimes(1);

    // Replace the registration while the refresh probe is in flight, and give
    // the NEW registration a fresh cache entry.
    manager.unregister(NETWORK_ID);
    const replacement = new FakeEngine(NETWORK_ID, 'network-torrserver');
    manager.register(replacement);
    const fresh = await manager.health(NETWORK_ID);
    expect(fresh.status).toBe('healthy');
    expect(replacement.getEngineStatus).toHaveBeenCalledTimes(1);

    // The stale probe now fails.
    gate.reject(new Error('stale registration failed'));
    await expect(refresh).resolves.toBeUndefined();

    // The failure cleanup was generation-guarded: the NEW cache entry
    // survived, so health() is served from cache WITHOUT re-probing.
    const again = await manager.health(NETWORK_ID);
    expect(again.status).toBe('healthy');
    expect(replacement.getEngineStatus).toHaveBeenCalledTimes(1);
  });
});

describe('EngineManagerError', () => {
  it('carries code/retryable/message and behaves as an Error (R26)', () => {
    const error = new EngineManagerError(
      'engine_stopped',
      true,
      'primary stopped',
    );
    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe('engine_stopped');
    expect(error.retryable).toBe(true);
    expect(error.message).toBe('primary stopped');
    const result = validateEngineError({
      code: error.code,
      retryable: error.retryable,
      message: error.message,
    });
    expect(result.valid).toBe(true);
  });
});
