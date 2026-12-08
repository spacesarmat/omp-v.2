import {
  validateModuleManifest,
  type ModuleManifest,
  type ModuleState,
} from '@omp/module-contracts';
import { NOOP_LOGGER, type Logger, type OmpError } from '@omp/diagnostics';
import type {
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