import { validRange } from 'semver';
import {
  canTransition,
  validateModuleManifest,
  type ModuleManifest,
  type ModuleState,
} from '@omp/module-contracts';
import { NOOP_LOGGER, type Logger, type OmpError } from '@omp/diagnostics';
import {
  PHASE_FAILURE_CODES,
  runPhase,
  type LifecyclePhase,
  type PhaseOutcome,
} from './lifecycle.js';
import { resolveDependencies, type ResolveInput } from './resolve.js';
import type {
  ModuleContext,
  ModuleDefinition,
  ModuleManagerOptions,
  Result,
} from './types.js';

const SCOPE = 'module-manager';

export const DEFAULT_TIMEOUTS = {
  initializeMs: 5000,
  startMs: 5000,
  stopMs: 5000,
} as const;

/**
 * Deep copy of a manifest's mutable structure (arrays and nested objects).
 * Manifests are schema-validated plain JSON data, so field-by-field cloning
 * is complete: scalars are copied by the spread, containers by explicit
 * copies. Used to snapshot the caller's manifest at registration and to
 * hand out a detached copy from getManifest().
 */
function cloneManifest(manifest: ModuleManifest): ModuleManifest {
  return {
    ...manifest,
    platforms: [...manifest.platforms],
    capabilities:
      manifest.capabilities === undefined
        ? undefined
        : [...manifest.capabilities],
    dependencies: manifest.dependencies?.map((dep) => ({ ...dep })),
    signature:
      manifest.signature === undefined ? undefined : { ...manifest.signature },
  };
}

interface Entry {
  readonly definition: ModuleDefinition;
  state: ModuleState;
}

type LifecycleCallback = (ctx: ModuleContext) => void | Promise<void>;

/**
 * Binds a lifecycle callback to the definition instance so class-instance
 * definitions keep their receiver (including private fields) when runPhase
 * invokes the stored callback bare. Arrow-function and object-literal
 * callbacks are unaffected by binding.
 */
function bindCallback(
  callback: LifecycleCallback | undefined,
  receiver: ModuleDefinition,
): LifecycleCallback | undefined {
  return callback === undefined ? undefined : callback.bind(receiver);
}

export class ModuleManager {
  readonly #entries = new Map<string, Entry>();
  readonly #inFlight = new Set<string>();
  readonly #options: ModuleManagerOptions;
  readonly #logger: Logger;
  readonly #timeouts: {
    initializeMs: number;
    startMs: number;
    stopMs: number;
  };

  constructor(options: ModuleManagerOptions) {
    // Defensive copy: later mutation of the caller's object must not change
    // manager behavior (platform is a primitive copied by the spread; the
    // supportedApiVersions array is copied explicitly).
    this.#options = {
      ...options,
      supportedApiVersions: [...options.supportedApiVersions],
    };
    this.#logger = options.logger ?? NOOP_LOGGER;
    // `??` treats an explicitly-present `undefined` (e.g. from a config
    // builder) as absent, so the 5000ms defaults always apply.
    this.#timeouts = {
      initializeMs:
        options.timeouts?.initializeMs ?? DEFAULT_TIMEOUTS.initializeMs,
      startMs: options.timeouts?.startMs ?? DEFAULT_TIMEOUTS.startMs,
      stopMs: options.timeouts?.stopMs ?? DEFAULT_TIMEOUTS.stopMs,
    };
  }

  register(definition: ModuleDefinition): Result {
    const manifest = definition.manifest;

    const validation = validateModuleManifest(manifest);
    if (!validation.valid) {
      return this.#reject(
        'MANIFEST_INVALID',
        validation.errors.join('; '),
        { moduleId: typeof manifest?.id === 'string' ? manifest.id : undefined },
      );
    }

    const platform = manifest.platforms.find(
      (p) => p === this.#options.platform,
    );
    if (platform === undefined) {
      return this.#reject('PLATFORM_INCOMPATIBLE', `platform '${this.#options.platform}' is not in manifest platforms`, {
        moduleId: manifest.id,
        details: { platform: this.#options.platform },
      });
    }

    if (!this.#options.supportedApiVersions.includes(manifest.apiVersion)) {
      return this.#reject('API_INCOMPATIBLE', `apiVersion ${manifest.apiVersion} is not supported`, {
        moduleId: manifest.id,
        details: { apiVersion: manifest.apiVersion },
      });
    }

    // SPEC-CORE-P1: `failed` is terminal within a session, and re-registration
    // starts a NEW cycle — so a failed id may be re-registered. Any other
    // existing state rejects with DUPLICATE_ID.
    const existing = this.#entries.get(manifest.id);
    if (existing !== undefined && existing.state !== 'failed') {
      return this.#reject('DUPLICATE_ID', `module '${manifest.id}' is already registered`, {
        moduleId: manifest.id,
      });
    }

    // Dependency ranges are semver ranges; validate them at the boundary so
    // an invalid range is reported as MANIFEST_INVALID (with depId/range)
    // instead of surfacing later as a misleading DEP_VERSION_MISMATCH.
    for (const dep of manifest.dependencies ?? []) {
      if (validRange(dep.version) === null) {
        return this.#reject(
          'MANIFEST_INVALID',
          `dependency '${dep.id}' has invalid semver range '${dep.version}'`,
          {
            moduleId: manifest.id,
            details: { depId: dep.id, range: dep.version },
          },
        );
      }
    }

    // Snapshot the definition: the stored manifest is a deep copy, so later
    // caller mutations or reuse of the same object cannot change an
    // already-registered entry. Callbacks are copied explicitly instead of
    // via object spread: spread copies own enumerable properties only and
    // would drop prototype methods on class-instance definitions, which
    // runPhase(undefined) would then treat as a successful no-op.
    this.#entries.set(manifest.id, {
      definition: {
        manifest: cloneManifest(manifest),
        init: bindCallback(definition.init, definition),
        start: bindCallback(definition.start, definition),
        stop: bindCallback(definition.stop, definition),
      },
      state: 'validated',
    });
    this.#logger.info(SCOPE, 'module registered', {
      moduleId: manifest.id,
      version: manifest.version,
    });
    return { ok: true };
  }

  getState(moduleId: string): ModuleState | undefined {
    return this.#entries.get(moduleId)?.state;
  }

  getManifest(moduleId: string): ModuleManifest | undefined {
    const manifest = this.#entries.get(moduleId)?.definition.manifest;
    if (manifest === undefined) return undefined;
    // Defensive copy: callers must not be able to mutate the registered
    // manifest (e.g. its dependencies) through the returned object.
    return cloneManifest(manifest);
  }

  list(): readonly string[] {
    return [...this.#entries.keys()];
  }

  /**
   * Resolves all registered modules topologically (re-entrant: only
   * `validated`/`blocked` modules are reprocessed). Returns the number of
   * modules in `resolved` state on success; on failure the FIRST error is
   * returned (recorded in the ErrorRecorder) and the rest are logged.
   */
  resolve(): Result<number> {
    const modules: ResolveInput[] = [];
    for (const [id, entry] of this.#entries) {
      modules.push({
        id,
        manifest: entry.definition.manifest,
        state: entry.state,
      });
    }

    const outcome = resolveDependencies(modules);
    for (const [id, state] of outcome.updates) {
      const entry = this.#entries.get(id);
      if (entry !== undefined) entry.state = state;
    }

    const [first, ...rest] = outcome.errors;
    if (first !== undefined) {
      for (const error of rest) {
        this.#logger.error(SCOPE, error.message, error);
      }
      this.#options.errorRecorder?.record(first);
      this.#logger.error(SCOPE, first.message, first);
      return { ok: false, error: first };
    }

    this.#logger.info(SCOPE, 'dependency resolution complete', {
      resolved: outcome.resolvedCount,
    });
    return { ok: true, value: outcome.resolvedCount };
  }

  async initialize(moduleId: string): Promise<Result> {
    return this.#lifecycle('initialize', moduleId);
  }

  async start(moduleId: string): Promise<Result> {
    return this.#lifecycle('start', moduleId);
  }

  async stop(moduleId: string): Promise<Result> {
    return this.#lifecycle('stop', moduleId);
  }

  async #lifecycle(phase: LifecyclePhase, moduleId: string): Promise<Result> {
    const target: ModuleState =
      phase === 'initialize'
        ? 'initialized'
        : phase === 'start'
          ? 'active'
          : 'disabled';
    const scope = `module:${moduleId}`;

    const entry = this.#entries.get(moduleId);
    if (entry === undefined) {
      return this.#reject(
        'UNKNOWN_MODULE',
        `module '${moduleId}' is not registered`,
        { moduleId },
      );
    }

    // Re-entrancy guard: while a lifecycle phase is in flight, further
    // lifecycle calls for the same module are rejected WITHOUT touching the
    // state owned by the in-flight phase (no double callback invocation, no
    // state corruption, and no `failed` transition for the rejected call).
    if (this.#inFlight.has(moduleId)) {
      return this.#reject(
        'INVALID_TRANSITION',
        `lifecycle phase '${phase}' is already in flight for module '${moduleId}'`,
        { moduleId, details: { concurrent: true, phase } },
      );
    }

    // Idempotent stop on an already-disabled module: no callback, no state change.
    if (phase === 'stop' && entry.state === 'disabled') {
      this.#logger.debug(scope, 'stop requested on disabled module (no-op)');
      return { ok: true };
    }

    const from = entry.state;
    if (!canTransition(from, target)) {
      // Plan rule: ANY lifecycle failure sets state `failed` (except the
      // idempotent stop no-op); `from -> failed` is a legal transition for
      // every non-terminal state.
      entry.state = 'failed';
      return this.#reject(
        'INVALID_TRANSITION',
        `transition ${from} -> ${target} is not allowed for module '${moduleId}'`,
        { moduleId, details: { from, to: target } },
      );
    }

    const callback =
      phase === 'initialize'
        ? entry.definition.init
        : phase === 'start'
          ? entry.definition.start
          : entry.definition.stop;
    const timeoutMs =
      phase === 'initialize'
        ? this.#timeouts.initializeMs
        : phase === 'start'
          ? this.#timeouts.startMs
          : this.#timeouts.stopMs;

    const ctx: ModuleContext = { moduleId, logger: this.#logger };
    this.#inFlight.add(moduleId);
    let outcome: PhaseOutcome;
    try {
      outcome = await runPhase(callback, ctx, timeoutMs);
    } finally {
      this.#inFlight.delete(moduleId);
    }

    if (outcome.outcome === 'done') {
      entry.state = target;
      this.#logger.info(scope, `${phase} complete`);
      return { ok: true };
    }

    entry.state = 'failed';
    if (outcome.outcome === 'timeout') {
      return this.#reject(
        'TIMEOUT',
        `${phase} timed out after ${timeoutMs}ms`,
        { moduleId, details: { phase } },
      );
    }

    const thrown = outcome.error;
    const message = thrown instanceof Error ? thrown.message : String(thrown);
    return this.#reject(
      PHASE_FAILURE_CODES[phase],
      `${phase} failed: ${message}`,
      {
        moduleId,
        details: {
          phase,
          message,
          ...(thrown instanceof Error && thrown.stack !== undefined
            ? { stack: thrown.stack }
            : {}),
        },
      },
    );
  }

  #reject(
    code: string,
    message: string,
    extra?: {
      moduleId?: string;
      details?: Record<string, unknown>;
    },
  ): Result {
    const error: OmpError = {
      code,
      message,
      ...(extra?.moduleId !== undefined ? { moduleId: extra.moduleId } : {}),
      ...(extra?.details !== undefined ? { details: extra.details } : {}),
    };
    this.#options.errorRecorder?.record(error);
    this.#logger.error(SCOPE, message, error);
    return { ok: false, error };
  }
}