export { ModuleManager, DEFAULT_TIMEOUTS } from './registry.js';
export { resolveDependencies } from './resolve.js';
export type { ResolveInput, ResolveResult } from './resolve.js';
export type {
  ModuleContext,
  ModuleDefinition,
  ModuleManagerOptions,
  ModuleTimeouts,
  Result,
} from './types.js';
export type { ModuleManifest, ModuleState } from '@omp/module-contracts';
export type { OmpError, Logger } from '@omp/diagnostics';