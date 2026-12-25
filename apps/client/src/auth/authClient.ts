// Auth client (app-wiring spec Task 5). Client for /v1/auth/* endpoints:
// passwordless email login. Chromium 53 baseline: no optional chaining, no
// nullish coalescing, no object spread, no async/await; Promise .then chains.
// Typed errors mirror the backend wire codes (verified in backend/internal/auth).

import type {
  HttpPort,
  HttpPortRequest,
  HttpPortResponse,
} from '@omp/userdata-transport';
import type { Session } from '../session/sessionStore';

export type AuthErrorCode =
  | 'invalid_email'
  | 'invalid_code'
  | 'code_expired'
  | 'rate_limited'
  | 'NETWORK_ERROR'
  | 'BAD_RESPONSE'
  | 'HTTP';

export class AuthError extends Error {
  readonly code: AuthErrorCode;
  readonly status?: number;
  readonly retryAfterSeconds?: number;

  constructor(
    message: string,
    code: AuthErrorCode,
    opts?: { status?: number; retryAfterSeconds?: number },
  ) {
    super(message);
    this.name = 'AuthError';
    this.code = code;
    this.status =
      opts && opts.status !== undefined ? opts.status : undefined;
    this.retryAfterSeconds =
      opts && opts.retryAfterSeconds !== undefined
        ? opts.retryAfterSeconds
        : undefined;
  }
}

const AUTH_ERROR_CODES: string[] = [
  'invalid_email',
  'invalid_code',
  'code_expired',
  'rate_limited',
];

function isAuthErrorCode(value: unknown): value is AuthErrorCode {
  return typeof value === 'string' && AUTH_ERROR_CODES.indexOf(value) !== -1;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseRetryAfter(
  headers: Record<string, string>,
): number | undefined {
  const raw = headers['retry-after'];
  if (raw === undefined) {
    return undefined;
  }
  const n = parseInt(raw, 10);
  if (isNaN(n) || n < 0) {
    return undefined;
  }
  return n;
}

function mapErrorResponse(res: HttpPortResponse): AuthError {
  let code: AuthErrorCode = 'HTTP';
  let parsed: unknown;
  try {
    parsed = JSON.parse(res.bodyText);
  } catch (cause) {
    void cause;
    parsed = null;
  }
  if (
    isPlainObject(parsed) &&
    isAuthErrorCode((parsed as { error?: unknown }).error)
  ) {
    code = (parsed as { error: AuthErrorCode }).error;
  }
  const retryAfter = parseRetryAfter(res.headers);
  const opts: { status?: number; retryAfterSeconds?: number } = {
    status: res.status,
  };
  if (retryAfter !== undefined) {
    opts.retryAfterSeconds = retryAfter;
  }
  return new AuthError('auth error: ' + code, code, opts);
}

export interface CreateAuthClientOptions {
  port: HttpPort;
  getToken: () => string | null | undefined;
}

export interface AuthClient {
  requestEmailCode(email: string): Promise<void>;
  verifyEmailCode(email: string, code: string): Promise<Session>;
  logout(): Promise<void>;
  /** Self-revoke the caller's own device (CodeRabbit PR #79: QR sessions
   *  carry a DEVICE token; POST /v1/auth/logout is session-only and answers
   *  401 for device tokens - auth/handler.go:315-317). The backend actor
   *  rule allows a device token to revoke only its own row (devices.go). */
  logoutDevice(deviceId: string): Promise<void>;
}

function copyHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (headers !== undefined) {
    const names = Object.keys(headers);
    for (let i = 0; i < names.length; i += 1) {
      const name = names[i];
      if (name === undefined) {
        continue;
      }
      out[name] = headers[name]!;
    }
  }
  return out;
}

export function createAuthClient(
  opts: CreateAuthClientOptions,
): AuthClient {
  const port = opts.port;
  const getToken = opts.getToken;

  function request(req: HttpPortRequest): Promise<HttpPortResponse> {
    // Promise.resolve().then(...) surfaces a synchronous throw from getToken
    // as a rejection, never as a sync throw bypassing .catch() (Greptile P2 precedent).
    // A port.request failure is wrapped into NETWORK_ERROR; status-gate
    // AuthErrors (thrown in the next .then) propagate as-is.
    return Promise.resolve()
      .then(() => getToken())
      .then((token) => {
        const headers = copyHeaders(req.headers);
        if (token !== null && token !== undefined && token !== '') {
          headers.Authorization = 'Bearer ' + token;
        }
        return port.request({
          method: req.method,
          path: req.path,
          body: req.body,
          headers: headers,
        });
      })
      .then(null, (cause) => {
        void cause;
        throw new AuthError('auth request failed', 'NETWORK_ERROR');
      });
  }

  return {
    requestEmailCode(email: string): Promise<void> {
      return request({
        method: 'POST',
        path: '/v1/auth/email/code',
        body: { email: email },
        headers: { 'Content-Type': 'application/json' },
      }).then((res) => {
        if (res.status < 200 || res.status >= 300) {
          throw mapErrorResponse(res);
        }
        // 202: body intentionally not read - uniform response, no existence oracle.
        return undefined;
      });
    },

    verifyEmailCode(email: string, code: string): Promise<Session> {
      return request({
        method: 'POST',
        path: '/v1/auth/email/verify',
        body: { email: email, code: code },
        headers: { 'Content-Type': 'application/json' },
      }).then((res) => {
        if (res.status < 200 || res.status >= 300) {
          throw mapErrorResponse(res);
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(res.bodyText);
        } catch (cause) {
          void cause;
          throw new AuthError(
            'invalid verify response body',
            'BAD_RESPONSE',
            { status: res.status },
          );
        }
        if (
          !isPlainObject(parsed) ||
          typeof parsed.token !== 'string' ||
          parsed.token === '' ||
          typeof parsed.accountId !== 'string' ||
          parsed.accountId === ''
        ) {
          throw new AuthError(
            'invalid verify response body',
            'BAD_RESPONSE',
            { status: res.status },
          );
        }
        return { token: parsed.token, accountId: parsed.accountId };
      });
    },

    logout(): Promise<void> {
      return Promise.resolve()
        .then(() => getToken())
        .then((token) => {
          if (token === null || token === undefined || token === '') {
            return undefined;
          }
          return request({
            method: 'POST',
            path: '/v1/auth/logout',
            headers: { 'Content-Type': 'application/json' },
          }).then((res) => {
            if (res.status < 200 || res.status >= 300) {
              throw mapErrorResponse(res);
            }
            return undefined;
          });
        });
    },

    logoutDevice(deviceId: string): Promise<void> {
      // QR device-token sign-out (CodeRabbit PR #79): DELETE
      // /v1/devices/{deviceId} with the device token as bearer - the
      // backend actor rule lets a device token revoke only its own row,
      // and revocation is idempotent (devices.go:139-147).
      return request({
        method: 'DELETE',
        path: '/v1/devices/' + encodeURIComponent(deviceId),
        headers: { 'Content-Type': 'application/json' },
      }).then((res) => {
        if (res.status < 200 || res.status >= 300) {
          throw mapErrorResponse(res);
        }
        return undefined;
      });
    },
  };
}
