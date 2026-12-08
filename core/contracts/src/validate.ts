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

export function validateModuleManifest(
  data: unknown,
): ValidationResult<ModuleManifest> {
  if (validate(data)) {
    return { valid: true, value: data };
  }
  const errors = (validate.errors ?? []).map(
    (issue) => `${issue.instancePath || '/'} ${issue.message}`,
  );
  return { valid: false, errors };
}
