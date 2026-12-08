import type { ModuleManifest } from '@omp/module-contracts';
import type { ErrorRecorder, Logger, OmpError } from '@omp/diagnostics';

export interface ModuleContext {
  readonly moduleId: string;
  readonly logger: Logger;
}

export interface ModuleDefinition {
  manifest: ModuleManifest;
  init?: (ctx: ModuleContext) => void | Promise<void>;
  start?: (ctx: ModuleContext) => void | Promise<void>;
  stop?: (ctx: ModuleContext) => void | Promise<void>;
}

export type Result<T = void> =
  | { ok: true; value?: T }
  | { ok: false; error: OmpError };

export interface ModuleTimeouts {
  initializeMs?: number;
  startMs?: number;
  stopMs?: number;
}

export interface ModuleManagerOptions {
  supportedApiVersions: number[];
  platform: string;
  timeouts?: ModuleTimeouts;
  logger?: Logger;
  errorRecorder?: ErrorRecorder;
}