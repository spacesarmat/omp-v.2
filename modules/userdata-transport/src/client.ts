/**
 * createUserDataTransport — client for the backend /v1/* user-data API
 * (design §4-§6): SyncApi + DeviceApi surface. Chromium 53 baseline:
 * .then/.catch chains only — no async/await, no fetch. Errors are typed
 * fields (cause is debug-only: a no-op on Chromium 53).
 */
import type {
  BootstrapResponse,
  DeviceApi,
  PullResponse,
  PushRequest,
  PushResponse,
  PushTransportOptions,
  RegisterDeviceRequest,
  RegisterDeviceResponse,
  SyncApi,
} from '@omp/userdata';
import {
  UserDataTransportError,
  mapRegisterResponseError,
  mapSyncResponseError,
} from './errors.js';
import type { HttpPort, HttpPortRequest, HttpPortResponse } from './port.js';

export interface UserDataTransportOptions {
  port: HttpPort;
  /**
   * Current auth token (session OR device-token). null/undefined/'' means
   * "no token" -> NO_TOKEN fail-fast (owner decision 2026-12-20): the port
   * is not touched. Sync or Promise — both supported.
   */
  getToken: () => string | null | undefined | Promise<string | null | undefined>;
  /** Default X-Client-Version for push (spec 06-Backend, ADR-030 phase 3). */
  clientVersion?: string;
  /**
   * Base path prefix for every request path (design §3: «путь = baseUrl +
   * path»). Default '' — paths stay same-origin relative (e.g.
   * '/v1/sync/pull?cursor=0&...').
   */
  baseUrl?: string;
}

export interface UserDataTransport extends SyncApi, DeviceApi {}

/**
 * Resolve the X-Client-Version value: explicit (push opts, `!== undefined`
 * semantics — an empty string wins and then drops the header) over the
 * factory default; strip one leading v/V; require bare major.minor.patch
 * (backend parseVersion). Invalid -> undefined (fail-safe: the server
 * verification gate deactivates, push does NOT fail).
 */
function clientVersionHeader(
  explicit: string | undefined,
  fallback: string | undefined,
): string | undefined {
  const value = explicit !== undefined ? explicit : fallback;
  if (value === undefined) {
    return undefined;
  }
  const stripped = value.replace(/^[vV]/, '');
  return /^\d+\.\d+\.\d+$/.test(stripped) ? stripped : undefined;
}

function requireToken(getToken: UserDataTransportOptions['getToken']): Promise<string> {
  // Promise.resolve().then(...) — a SYNCHRONOUS throw from getToken must
  // surface as a rejection of the returned promise, never as a sync throw
  // that bypasses .catch() (Greptile P2 on PR #64).
  return Promise.resolve()
    .then(() => getToken())
    .then((token) => {
      if (token === null || token === undefined || token === '') {
        throw new UserDataTransportError('NO_TOKEN', 'no auth token available');
      }
      return token;
    });
}

type Validator<T> = (parsed: unknown, status: number) => T;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function badResponse(status: number, what: string, cause?: unknown): UserDataTransportError {
  return new UserDataTransportError('BAD_RESPONSE', `invalid ${what} response from server`, {
    status,
    cause,
  });
}

/**
 * Server wipe_generation (ADR-029). The engine reads generation with `?? 0`
 * and a STRICT comparison against the stored value, so a non-numeric
 * generation (e.g. the string "0" from a misconfigured proxy) would trip a
 * false wipe and clear the outbox. The backend emits int64 JSON (number or
 * absent, never null); reject anything else as BAD_RESPONSE (CodeRabbit
 * Major on PR #64).
 */
function requireGeneration(parsed: Record<string, unknown>, status: number): void {
  if (parsed.generation !== undefined && typeof parsed.generation !== 'number') {
    throw new UserDataTransportError('BAD_RESPONSE', 'generation must be a number when present', {
      status,
    });
  }
}

function validatePush(parsed: unknown, status: number): PushResponse {
  if (!isPlainObject(parsed) || !Array.isArray(parsed.results) || typeof parsed.cursor !== 'number') {
    throw badResponse(status, 'push');
  }
  requireGeneration(parsed, status);
  return parsed as unknown as PushResponse;
}

function validatePull(parsed: unknown, status: number): PullResponse {
  if (
    !isPlainObject(parsed) ||
    !Array.isArray(parsed.changes) ||
    typeof parsed.nextCursor !== 'number' ||
    typeof parsed.hasMore !== 'boolean'
  ) {
    throw badResponse(status, 'pull');
  }
  requireGeneration(parsed, status);
  return parsed as unknown as PullResponse;
}

function validateBootstrap(parsed: unknown, status: number): BootstrapResponse {
  if (!isPlainObject(parsed) || !isPlainObject(parsed.snapshot) || typeof parsed.cursor !== 'number') {
    throw badResponse(status, 'bootstrap');
  }
  requireGeneration(parsed, status);
  return parsed as unknown as BootstrapResponse;
}

function validateRegister(parsed: unknown, status: number): RegisterDeviceResponse {
  if (!isPlainObject(parsed) || parsed.status !== 'registered' || typeof parsed.deviceId !== 'string') {
    throw badResponse(status, 'register');
  }
  return parsed as unknown as RegisterDeviceResponse;
}

/** Factory for the user-data transport client. */
export function createUserDataTransport(options: UserDataTransportOptions): UserDataTransport {
  if (
    options === null ||
    options === undefined ||
    typeof options.port?.request !== 'function' ||
    typeof options.getToken !== 'function'
  ) {
    throw new Error('userdata-transport: port and getToken are required');
  }

  /** Base path prefix for every request path (design §3); '' = same-origin. */
  const baseUrl = options.baseUrl ?? '';

  /**
   * Core request pipeline: token -> port.request -> status gate -> JSON
   * parse -> shape validation. Two-argument then(): the rejection handler
   * fires ONLY for port.request rejections (NETWORK_ERROR); errors thrown
   * by the fulfilled handler (map/validate) pass through unwrapped.
   */
  function send<T>(
    req: HttpPortRequest,
    mapError: (res: HttpPortResponse) => Error,
    validate: Validator<T>,
  ): Promise<T> {
    return requireToken(options.getToken).then((token) => {
      const headers: Record<string, string> = {
        ...req.headers,
        Authorization: `Bearer ${token}`,
      };
      return options.port.request({ ...req, path: baseUrl + req.path, headers }).then(
        (res) => {
          if (res.status < 200 || res.status >= 300) {
            throw mapError(res);
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(res.bodyText);
          } catch (cause) {
            throw badResponse(res.status, 'response body', cause);
          }
          return validate(parsed, res.status);
        },
        (cause: unknown) => {
          throw new UserDataTransportError('NETWORK_ERROR', 'userdata transport request failed', {
            cause,
          });
        },
      );
    });
  }

  return {
    push(req: PushRequest, opts?: PushTransportOptions): Promise<PushResponse> {
      const version = clientVersionHeader(opts?.clientVersion, options.clientVersion);
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (version !== undefined) {
        headers['X-Client-Version'] = version;
      }
      return send(
        { method: 'POST', path: '/v1/sync/push', body: req, headers },
        mapSyncResponseError,
        validatePush,
      );
    },

    pull(cursor: number, limit: number, generation: number): Promise<PullResponse> {
      const query =
        `cursor=${encodeURIComponent(cursor)}` +
        `&limit=${encodeURIComponent(limit)}` +
        `&generation=${encodeURIComponent(generation)}`;
      return send(
        { method: 'GET', path: `/v1/sync/pull?${query}` },
        mapSyncResponseError,
        validatePull,
      );
    },

    bootstrap(): Promise<BootstrapResponse> {
      return send(
        { method: 'POST', path: '/v1/sync/bootstrap', body: {} },
        mapSyncResponseError,
        validateBootstrap,
      );
    },

    registerDevice(req: RegisterDeviceRequest): Promise<RegisterDeviceResponse> {
      const body = { deviceId: req.deviceId, name: req.name, platform: req.platform };
      return send(
        { method: 'POST', path: '/v1/devices/register', body },
        mapRegisterResponseError,
        validateRegister,
      );
    },
  };
}