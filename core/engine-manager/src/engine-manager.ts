import {
  validateEngineManagerConfig,
  type EngineError,
  type EngineErrorCode,
  type EngineHealth,
  type EngineManagerConfig,
  type EngineStatus,
} from '@omp/torrent-engine-contracts';
import {
  NOOP_LOGGER,
  type ErrorRecorder,
  type Logger,
  type OmpError,
} from '@omp/diagnostics';
import { deriveHealth, isValidEngineId } from './types.js';
import type { TorrentEngineAdapter } from './types.js';

const SCOPE = 'engine-manager';

/**
 * The contract's EngineErrorCode enum values (torrent-engine.schema.json
 * $defs/EngineErrorCode), used to recognise EngineError-shaped adapter
 * probe rejections (R26). Kept in sync with the generated contract.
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
 * Async operational failure (R26): select() and health() reject ONLY with
 * this class. It extends Error and implements the EngineError contract shape
 * ({ code, retryable, message }); the EngineErrorCode vocabulary is shared
 * with diagnostics (OmpError.code — single error vocabulary).
 */
export class EngineManagerError extends Error implements EngineError {
  readonly code: EngineErrorCode;
  readonly retryable: boolean;

  constructor(code: EngineErrorCode, retryable: boolean, message: string) {
    super(message);
    this.name = 'EngineManagerError';
    this.code = code;
    this.retryable = retryable;
  }
}

export interface EngineManagerDeps {
  logger?: Logger;
  errorRecorder?: ErrorRecorder;
}

/**
 * Engine selection / fallback manager — the TOR-005 core (design lines
 * 180-197). Owns the registered engine adapters, the health cache and the
 * active-engine pointer; selection and failover follow the fallback policy.
 */
export class EngineManager {
  readonly #config: EngineManagerConfig;
  readonly #engines = new Map<string, TorrentEngineAdapter>();
  readonly #healthCache = new Map<string, EngineHealth>();
  /**
   * KG (PR #28 review): per-engine registration generation. Bumped on every
   * register()/unregister() of that id, so an asynchronous probe/selection
   * started for one registration can detect that the id was unregistered or
   * REPLACED while it was in flight (and discard its stale result instead of
   * writing the health cache / committing the selection for a registration
   * that no longer exists). Monotonic per id; entries are never deleted.
   */
  readonly #registrationGen = new Map<string, number>();
  #activeEngineId: string | null = null;
  readonly #logger: Logger;
  readonly #errorRecorder?: ErrorRecorder;

  constructor(config: EngineManagerConfig, deps: EngineManagerDeps = {}) {
    // R25: config is validated with the contract validator; an invalid config
    // is a programming error -> plain Error joining the validator messages.
    const validation = validateEngineManagerConfig(config);
    if (!validation.valid) {
      throw new Error(validation.errors.join('; '));
    }
    this.#config = config;
    this.#logger = deps.logger ?? NOOP_LOGGER;
    this.#errorRecorder = deps.errorRecorder;
  }

  /**
   * Registers an engine adapter. An invalid engineId or a duplicate
   * registration is a programming error -> plain Error (R25); the contract
   * EngineError shape is reserved for async operational failures (R26).
   */
  register(adapter: TorrentEngineAdapter): void {
    const { engineId } = adapter;
    if (!isValidEngineId(engineId)) {
      throw new Error(`invalid engineId: ${engineId}`);
    }
    if (this.#engines.has(engineId)) {
      throw new Error(`duplicate engineId: ${engineId}`);
    }
    this.#engines.set(engineId, adapter);
    // KG (PR #28 review): a (re-)registration is a new epoch for this id, so
    // any probe still in flight from a previous registration is stale.
    this.#bumpRegistrationGen(engineId);
  }

  /**
   * Removes an engine adapter. Idempotent: an unknown id is a no-op (R25).
   * Unregistering the ACTIVE engine clears activeEngineId and deletes its
   * health-cache entry, so the next select() re-runs selection (failover).
   */
  unregister(engineId: string): void {
    if (!this.#engines.has(engineId)) return;
    this.#engines.delete(engineId);
    this.#healthCache.delete(engineId);
    // KG (PR #28 review): ending the registration invalidates every probe
    // for this id that is still in flight (their completions are discarded).
    this.#bumpRegistrationGen(engineId);
    if (this.#activeEngineId === engineId) {
      this.#activeEngineId = null;
    }
  }

  /** KG: advances the registration generation of one engine id (monotonic). */
  #bumpRegistrationGen(engineId: string): void {
    this.#registrationGen.set(
      engineId,
      (this.#registrationGen.get(engineId) ?? 0) + 1,
    );
  }

  /** KG: the current registration generation of an engine id (0 if unknown). */
  #registrationGenOf(engineId: string): number {
    return this.#registrationGen.get(engineId) ?? 0;
  }

  /** The engine selected by the last successful select(), if any. */
  activeEngineId(): string | null {
    return this.#activeEngineId;
  }

  /**
   * TOR-005 engine selection (design lines 184-187, ruling R24).
   *
   * The primary is ALWAYS config.preferredEngine and the fallback ALWAYS
   * config.fallbackEngine, in all four policies; the contract does not
   * enforce kind/policy consistency, so no kind check is performed (mirrors
   * the Rust models.rs validate(): pattern + enum only).
   *
   * - The primary is probed FRESH on every call (never trusts the cache);
   *   healthy -> primary selected.
   * - prefer-network / prefer-local: a degraded OR unavailable primary ->
   *   fallback selected IF registered. The fallback itself is NOT
   *   health-probed: registration is the only condition (design wording
   *   «если зарегистрирован», no-fallback-probe decision).
   * - network-only / local-only: the fallback is NEVER used, even if
   *   registered; an unhealthy primary -> EngineError.
   * - Unified principle: degraded = not-healthy in every policy.
   * - An UNREGISTERED primary counts as unavailable (no probe possible); a
   *   probe REJECTION counts as unavailable (health unconfirmed = worst
   *   case). Both take the fallback path under prefer-*, and produce an
   *   EngineError under *-only.
   *
   * Selection failures reject with EngineManagerError: primary state
   * 'stopped' -> code 'engine_stopped'; anything else (including 'error',
   * unregistered, probe-rejected) -> 'unknown'; retryable is true in all
   * selection-failure cases. The message names the policy, the engine ids
   * and the reason.
   */
  async select(): Promise<TorrentEngineAdapter> {
    const { preferredEngine, fallbackEngine, fallbackPolicy } = this.#config;
    const allowsFallback =
      fallbackPolicy === 'prefer-network' || fallbackPolicy === 'prefer-local';

    const primary = this.#engines.get(preferredEngine);
    let primaryState: EngineStatus['state'] | null = null;
    let reason: string;

    if (primary === undefined) {
      // An unregistered primary cannot be probed -> unavailable (R24).
      reason = `engine '${preferredEngine}' is not registered`;
    } else {
      try {
        // KG (PR #28 review): #probe captures the registration generation
        // before its await and flags the result stale if the engine was
        // unregistered (or replaced) while the probe was in flight. A stale
        // probe must NOT commit the selection (it would restore the removed
        // adapter as active).
        const { health, status, stale } = await this.#probe(primary);
        if (stale) {
          reason = `engine '${preferredEngine}' was unregistered during selection`;
        } else {
          primaryState = status.state;
          if (health.status === 'healthy') {
            this.#activeEngineId = preferredEngine;
            return primary;
          }
          // Degraded/unavailable -> fallback path (degraded = not-healthy, R24).
          reason = `engine '${preferredEngine}' is ${health.status} (state '${status.state}')`;
        }
      } catch (err) {
        // A probe rejection means health is unconfirmed = worst case (R24).
        const normalized = this.#normalizeProbeError(err);
        this.#recordFailure(normalized, {
          engineId: preferredEngine,
          phase: 'select-probe',
        });
        reason = `status probe for engine '${preferredEngine}' failed: ${normalized.message}`;
      }
    }

    if (allowsFallback) {
      const fallback = this.#engines.get(fallbackEngine);
      if (fallback !== undefined) {
        // No health probe of the fallback: registration is the only condition.
        this.#activeEngineId = fallbackEngine;
        return fallback;
      }
    }

    // Selection failure (R24): state 'stopped' -> engine_stopped; otherwise
    // (including 'error', unregistered, probe-rejected) -> unknown.
    const code: EngineErrorCode =
      primaryState === 'stopped' ? 'engine_stopped' : 'unknown';
    const fallbackNote = allowsFallback
      ? `; fallback engine '${fallbackEngine}' is not registered`
      : `; fallback engine '${fallbackEngine}' is unused by this policy`;
    const error = new EngineManagerError(
      code,
      true,
      `engine selection failed (policy=${fallbackPolicy}): ${reason}${fallbackNote}`,
    );
    this.#recordFailure(error, {
      policy: fallbackPolicy,
      preferredEngine,
      fallbackEngine,
      reason,
    });
    throw error;
  }

  /**
   * Engine health lookup (R27).
   *
   * - health(engineId): cache hit -> cached value; cache miss -> fresh probe
   *   + cache; probe failure -> EngineManagerError (normalized, R26); an id
   *   that is not registered -> EngineManagerError { code: 'not_found',
   *   retryable: false }.
   * - health() with no argument: the ACTIVE engine's health (cache; fresh
   *   probe if absent); no active engine -> not_found.
   *
   * not_found rejections are contract-defined answers to queries about
   * unregistered/absent engines (usage errors, not operational failures),
   * so they are intentionally NOT recorded in diagnostics.
   */
  async health(engineId?: string): Promise<EngineHealth> {
    const id = engineId ?? this.#activeEngineId;
    if (id === null) {
      throw new EngineManagerError(
        'not_found',
        false,
        'no active engine to report health for',
      );
    }

    const cached = this.#healthCache.get(id);
    if (cached !== undefined) return cached;

    const adapter = this.#engines.get(id);
    if (adapter === undefined) {
      throw new EngineManagerError(
        'not_found',
        false,
        `engine '${id}' is not registered`,
      );
    }

    try {
      const { health } = await this.#probe(adapter);
      return health;
    } catch (err) {
      const normalized = this.#normalizeProbeError(err);
      this.#recordFailure(normalized, { engineId: id, phase: 'health' });
      throw normalized;
    }
  }

  /**
   * Best-effort health refresh over ALL registered adapters (R27).
   *
   * Promise.allSettled — refresh() NEVER rejects. A per-adapter probe
   * failure is recorded (logger.error + errorRecorder) and the engine's
   * cache entry is DELETED: stale is worse than absent, the next health(id)
   * re-probes.
   *
   * KG (PR #28 review): the registration generation of each adapter is
   * captured before probing; the failure cleanup (cache delete) only runs
   * while the registration is unchanged, so a refresh started for one
   * registration can never delete the cache entry of a later replacement
   * (unregister + re-register with the same id while the probe is in
   * flight).
   */
  async refresh(): Promise<void> {
    const adapters = [...this.#engines.values()];
    const generations = adapters.map((adapter) =>
      this.#registrationGenOf(adapter.engineId),
    );
    const results = await Promise.allSettled(
      adapters.map((adapter) => this.#probe(adapter)),
    );
    for (let index = 0; index < results.length; index += 1) {
      const result = results[index];
      const adapter = adapters[index];
      if (result === undefined || adapter === undefined) continue;
      if (result.status === 'rejected') {
        // KG: clean up only while the registration is unchanged.
        if (this.#registrationGenOf(adapter.engineId) === generations[index]) {
          this.#healthCache.delete(adapter.engineId);
        }
        const normalized = this.#normalizeProbeError(result.reason);
        this.#recordFailure(normalized, {
          engineId: adapter.engineId,
          phase: 'refresh',
        });
      }
    }
  }

  /**
   * The single probe pipeline shared by select/health/refresh (R27/R28):
   * getEngineStatus() -> deriveHealth(status, engineId) -> cache.set.
   * The adapter's own health() method is NOT called (it serves other
   * consumers; EngineStatus.state is the source of truth, design 191-192).
   * Rejections propagate to the caller for normalization (R26).
   *
   * KG (PR #28 review): the registration generation of the probed engine is
   * captured BEFORE the await and re-checked before the cache write. If the
   * engine was unregistered or replaced while the probe was in flight, the
   * result is marked `stale` and the health cache is NOT written (otherwise
   * the write would restore the deleted entry: a later health(id) would
   * succeed for an unregistered engine, and a replacement with the same id
   * would receive the old adapter's health without a probe).
   */
  async #probe(adapter: TorrentEngineAdapter): Promise<{
    health: EngineHealth;
    status: EngineStatus;
    stale: boolean;
  }> {
    const generation = this.#registrationGenOf(adapter.engineId);
    const status = await adapter.getEngineStatus();
    const health = deriveHealth(status, adapter.engineId);
    const stale = this.#registrationGenOf(adapter.engineId) !== generation;
    if (!stale) {
      this.#healthCache.set(adapter.engineId, health);
    }
    return { health, status, stale };
  }

  /**
   * R26 normalization of adapter probe rejections: an EngineError-shaped
   * value (code in the EngineErrorCode enum, retryable boolean, message
   * string) passes through unchanged (re-wrapped as EngineManagerError so
   * rejections keep a single class); anything else wraps as
   * { code: 'unknown', retryable: true, message: String(err) }.
   */
  #normalizeProbeError(err: unknown): EngineManagerError {
    if (err instanceof EngineManagerError) return err;
    if (isEngineErrorShaped(err)) {
      return new EngineManagerError(err.code, err.retryable, err.message);
    }
    return new EngineManagerError('unknown', true, String(err));
  }

  /**
   * Diagnostics for operational failures (event-bus pattern, R26): record
   * first, then log. OmpError.code uses the EngineErrorCode vocabulary.
   */
  #recordFailure(
    error: EngineManagerError,
    details: Record<string, unknown>,
  ): void {
    const ompError: OmpError = {
      code: error.code,
      message: error.message,
      details,
    };
    this.#errorRecorder?.record(ompError);
    this.#logger.error(SCOPE, error.message, ompError);
  }
}

function isEngineErrorShaped(value: unknown): value is EngineError {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as {
    code?: unknown;
    retryable?: unknown;
    message?: unknown;
  };
  return (
    typeof candidate.code === 'string' &&
    ENGINE_ERROR_CODES.has(candidate.code) &&
    typeof candidate.retryable === 'boolean' &&
    typeof candidate.message === 'string'
  );
}
