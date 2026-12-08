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

interface Entry {
  readonly definition: ModuleDefinition;
  state: ModuleState;
}

export class ModuleManager {
  readonly #entries = new Map<string, Entry>();
  readonly #options: ModuleManagerOptions;
  readonly #logger: Logger;
  readonly #timeouts: {
    initializeMs: number;
    startMs: number;
    stopMs: number;
  };

  constructor(options: ModuleManagerOptions) {
    this.#options = options;
    this.#logger = options.logger ?? NOOP_LOGGER;
    this.#timeouts = { ...DEFAULT_TIMEOUTS, ...options.timeouts };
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

    if (this.#entries.has(manifest.id)) {
      return this.#reject('DUPLICATE_ID', `module '${manifest.id}' is already registered`, {
        moduleId: manifest.id,
      });
    }

    this.#entries.set(manifest.id, { definition, state: 'validated' });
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
    return this.#entries.get(moduleId)?.definition.manifest;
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
    const outcome = await runPhase(callback, ctx, timeoutMs);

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