/**
 * Transport errors (design §5): wire-body parsing, Retry-After parsing and
 * the mappers from HTTP responses to typed errors.
 *
 * Messages never embed user data (module rule). `cause` is DEBUG-ONLY:
 * the ES2022 Error cause option is a no-op on Chromium 53 (shipped ~Chrome
 * 93), so data the caller needs lives in typed fields, never in cause.
 */
import {
  DeviceRegistrationError,
  UserDataError,
  type DeviceRegistrationCode,
} from '@omp/userdata';
import type { HttpPortResponse } from './port.js';

export type TransportErrorCode = 'NETWORK_ERROR' | 'BAD_RESPONSE' | 'NO_TOKEN' | 'HTTP';

export interface UserDataTransportErrorInit {
  cause?: unknown;
  status?: number;
  wireCode?: string;
  retryAfterSeconds?: number;
}

export class UserDataTransportError extends Error {
  readonly code: TransportErrorCode;
  readonly status?: number;
  readonly wireCode?: string;
  readonly retryAfterSeconds?: number;

  constructor(code: TransportErrorCode, message: string, init?: UserDataTransportErrorInit) {
    super(message, init?.cause !== undefined ? { cause: init.cause } : undefined);
    this.name = 'UserDataTransportError';
    this.code = code;
    this.status = init?.status;
    this.wireCode = init?.wireCode;
    this.retryAfterSeconds = init?.retryAfterSeconds;
  }
}

export interface DeviceRegistrationTransportErrorInit {
  cause?: unknown;
  status?: number;
  retryAfterSeconds?: number;
}

export class DeviceRegistrationTransportError extends DeviceRegistrationError {
  readonly status?: number;
  readonly retryAfterSeconds?: number;

  constructor(
    code: DeviceRegistrationCode,
    message: string,
    init?: DeviceRegistrationTransportErrorInit,
  ) {
    super(code, message, init?.cause !== undefined ? { cause: init.cause } : undefined);
    this.name = 'DeviceRegistrationTransportError';
    this.status = init?.status;
    this.retryAfterSeconds = init?.retryAfterSeconds;
  }
}

/**
 * The eight wire codes of POST /v1/devices/register (verbatim from
 * DeviceRegistrationCode in @omp/userdata; spec 06-Backend :1051-1075).
 */
const REGISTER_WIRE_CODES: ReadonlySet<string> = new Set<string>([
  'invalid_body',
  'invalid_device_id',
  'invalid_name',
  'invalid_platform',
  'forbidden',
  'device_account_conflict',
  'body_too_large',
  'rate_limited',
]);

function isRegisterWireCode(code: string): code is DeviceRegistrationCode {
  return REGISTER_WIRE_CODES.has(code);
}

/** Parse the wire body `{"error": "<CODE>"}` (backend writeError shape). */
export function parseWireErrorCode(bodyText: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return undefined;
  }
  const code = (parsed as { error?: unknown }).error;
  return typeof code === 'string' && code !== '' ? code : undefined;
}

/** Parse integer Retry-After seconds (the server sends ceil'd integers). */
export function parseRetryAfterSeconds(headers: Record<string, string>): number | undefined {
  const raw = headers['retry-after'];
  if (raw === undefined || !/^\d+$/.test(raw)) {
    return undefined;
  }
  return Number(raw);
}

/**
 * Non-2xx of the sync endpoints (push/pull/bootstrap). 409
 * FULL_RESYNC_REQUIRED is the engine's resync signal (isFullResyncRequired
 * in pull.ts accepts UserDataError); any OTHER 409 code stays an HTTP
 * error — only FULL_RESYNC_REQUIRED may swallow a batch as a resync.
 */
export function mapSyncResponseError(res: HttpPortResponse): Error {
  const wireCode = parseWireErrorCode(res.bodyText);
  if (res.status === 409 && wireCode === 'FULL_RESYNC_REQUIRED') {
    return new UserDataError('FULL_RESYNC_REQUIRED', 'server demanded full resync');
  }
  return new UserDataTransportError(
    'HTTP',
    `sync request failed: HTTP ${res.status}${wireCode !== undefined ? ` ${wireCode}` : ''}`,
    {
      status: res.status,
      wireCode,
      retryAfterSeconds: parseRetryAfterSeconds(res.headers),
    },
  );
}

/**
 * Non-2xx of POST /v1/devices/register: the eight wire codes map to
 * DeviceRegistrationTransportError (typed status/retryAfterSeconds — the
 * caller reads them programmatically; cause would be lost on Chromium 53).
 * Unknown codes and unparsable bodies stay HTTP errors.
 */
export function mapRegisterResponseError(res: HttpPortResponse): Error {
  const wireCode = parseWireErrorCode(res.bodyText);
  if (wireCode !== undefined && isRegisterWireCode(wireCode)) {
    return new DeviceRegistrationTransportError(
      wireCode,
      `device registration rejected: HTTP ${res.status} ${wireCode}`,
      {
        status: res.status,
        retryAfterSeconds: parseRetryAfterSeconds(res.headers),
      },
    );
  }
  return new UserDataTransportError(
    'HTTP',
    `device registration failed: HTTP ${res.status}${wireCode !== undefined ? ` ${wireCode}` : ''}`,
    {
      status: res.status,
      wireCode,
      retryAfterSeconds: parseRetryAfterSeconds(res.headers),
    },
  );
}