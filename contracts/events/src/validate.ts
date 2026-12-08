import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import type { EventEnvelope } from './generated/event-envelope.js';
import { eventEnvelopeSchema } from './generated/event-envelope.schema.js';

export type ValidationResult<T> =
  | { valid: true; value: T }
  | { valid: false; errors: string[] };

const ajv = new Ajv2020({ strict: true });
addFormats(ajv);

const validate = ajv.compile<EventEnvelope>(eventEnvelopeSchema);

export function validateEventEnvelope(
  data: unknown,
): ValidationResult<EventEnvelope> {
  if (validate(data)) {
    return { valid: true, value: data };
  }
  const errors = (validate.errors ?? []).map(
    (issue) => `${issue.instancePath || '/'} ${issue.message}`,
  );
  return { valid: false, errors };
}
