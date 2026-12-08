export { moduleManifestSchema } from './generated/module-manifest.schema.js';
export { validateModuleManifest } from './validate.js';
export type { ValidationResult } from './validate.js';
export type * from './generated/module-manifest.js';
export { LIFECYCLE_TRANSITIONS, canTransition } from './lifecycle.js';
export type { ModuleState } from './lifecycle.js';
