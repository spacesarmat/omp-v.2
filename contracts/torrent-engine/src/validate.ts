import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import type { ValidateFunction } from 'ajv';
import type {
  AddTorrentRequest,
  EngineCapabilities,
  EngineError,
  EngineEvent,
  EngineHealth,
  EngineManagerConfig,
  EngineStatus,
  TorrentStatus,
} from './generated/torrent-engine.js';
import { torrentEngineSchema } from './generated/torrent-engine.schema.js';

export type ValidationResult<T> =
  | { valid: true; value: T }
  | { valid: false; errors: string[] };

const ajv = new Ajv2020({ strict: true });
addFormats(ajv);

// The root schema is a registry: every model lives in $defs and the root
// properties reference them (so codegen emits each interface). At runtime we
// compile each $defs entry individually via a local $ref wrapper.
function compileModel<T>(modelName: string) {
  const wrapper = {
    $schema: torrentEngineSchema.$schema,
    $id: `https://omp.local/schemas/torrent-engine.model.${modelName}`,
    $ref: `#/$defs/${modelName}`,
    $defs: torrentEngineSchema.$defs,
  };
  return ajv.compile<T>(wrapper);
}

const checkAddTorrentRequest = compileModel<AddTorrentRequest>('AddTorrentRequest');
const checkTorrentStatus = compileModel<TorrentStatus>('TorrentStatus');
const checkEngineError = compileModel<EngineError>('EngineError');
const checkEngineEvent = compileModel<EngineEvent>('EngineEvent');
const checkEngineStatus = compileModel<EngineStatus>('EngineStatus');
const checkEngineManagerConfig = compileModel<EngineManagerConfig>('EngineManagerConfig');
const checkEngineCapabilities = compileModel<EngineCapabilities>('EngineCapabilities');
const checkEngineHealth = compileModel<EngineHealth>('EngineHealth');

/**
 * Boundary guard: ajv's `type: object` also accepts class instances and
 * prototype-chained objects. Only plain objects are valid models.
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function wrap<T>(
  validate: ValidateFunction,
  data: unknown,
): ValidationResult<T> {
  if (!isPlainObject(data)) {
    return { valid: false, errors: ['value must be a plain object'] };
  }
  if (validate(data)) {
    return { valid: true, value: data as T };
  }
  return {
    valid: false,
    errors: validate.errors?.map((e) => e.message ?? 'unknown error') ?? [],
  };
}

export function validateAddTorrentRequest(
  data: unknown,
): ValidationResult<AddTorrentRequest> {
  return wrap(checkAddTorrentRequest, data);
}

export function validateTorrentStatus(
  data: unknown,
): ValidationResult<TorrentStatus> {
  return wrap(checkTorrentStatus, data);
}

export function validateEngineError(
  data: unknown,
): ValidationResult<EngineError> {
  return wrap(checkEngineError, data);
}

export function validateEngineEvent(
  data: unknown,
): ValidationResult<EngineEvent> {
  return wrap(checkEngineEvent, data);
}

export function validateEngineStatus(
  data: unknown,
): ValidationResult<EngineStatus> {
  return wrap(checkEngineStatus, data);
}

export function validateEngineManagerConfig(
  data: unknown,
): ValidationResult<EngineManagerConfig> {
  return wrap(checkEngineManagerConfig, data);
}

export function validateEngineCapabilities(
  data: unknown,
): ValidationResult<EngineCapabilities> {
  return wrap(checkEngineCapabilities, data);
}

export function validateEngineHealth(
  data: unknown,
): ValidationResult<EngineHealth> {
  return wrap(checkEngineHealth, data);
}