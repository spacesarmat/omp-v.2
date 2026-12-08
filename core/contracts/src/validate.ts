import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import type { ModuleManifest } from './generated/module-manifest.js';
import { moduleManifestSchema } from './generated/module-manifest.schema.js';

export type ValidationResult<T> =
  | { valid: true; value: T }
  | { valid: false; errors: string[] };

const ajv = new Ajv2020({ strict: true });
addFormats(ajv);

const validate = ajv.compile<ModuleManifest>(moduleManifestSchema);

/**
 * Boundary guard: ajv's `type: object` also accepts class instances and
 * prototype-chained objects. Only plain objects are valid manifests.
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function validateModuleManifest(
  data: unknown,
): ValidationResult<ModuleManifest> {
  if (!isPlainObject(data)) {
    return { valid: false, errors: ['expected a plain object'] };
  }
  if (validate(data)) {
    return { valid: true, value: data };
  }
  const errors = (validate.errors ?? []).map(
    (issue) => `${issue.instancePath || '/'} ${issue.message}`,
  );
  return { valid: false, errors };
}
