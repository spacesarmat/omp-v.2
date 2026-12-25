// Backend-auth client (plan task 5). Mirrors the wire contract of
// apps/client/src/auth/authClient.ts: POST /v1/auth/email/code and
// POST /v1/auth/email/verify (fetch + JSON; mobile has no Chromium-53
// limit), typed error codes verified against the backend (backend/internal/
// auth). Mobile stays self-contained: StorageLike is re-declared here with
// the same shape as apps/client/src/settings/settings.ts (no cross-app
// imports), same pattern as networkBindings.ts.
//
// Security (ADR-018 / ADR-023 §4, binding): the session token goes ONLY
// into the SecretStore under SESSION_SECRET_REF (Keystore/Keychain; the
// real impl is task 8, wiring task 13) and into in-memory state - NEVER
// into StorageLike. baseUrl is non-secret and lives in StorageLike under
// BACKEND_BASE_URL_KEY. getSession() is sync so provider token-getters
// (task 6: () => auth.getSession()?.token ?? null) stay synchronous.

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Minimal string-ref secret store; Task 8 provides the Keystore impl,
 *  tests use a memory store. Async to match platform keychain APIs. */
export interface SecretStore {
  get(ref: string): Promise<string | null>;
  set(ref: string, value: string): Promise<void>;
  delete(ref: string): Promise<void>;
}

export interface Session {
  token: string;
  accountId?: string;
}

export interface BackendAuth {
  getBaseUrl(): string | null;
  setBaseUrl(url: string): Promise<void>;
  requestEmailCode(email: string): Promise<void>;
  verifyEmailCode(email: string, code: string): Promise<Session>;
  /** Loads the session from the SecretStore into memory. */
  init(): Promise<void>;
  getSession(): Session | null;
  /** Deletes the secret ref and clears memory (baseUrl survives). */
  logout(): Promise<void>;
}

export const BACKEND_BASE_URL_KEY = 'omp.backend.baseUrl.v1';
export const SESSION_SECRET_REF = 'omp.backend.session';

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
    this.status = opts?.status;
    this.retryAfterSeconds = opts?.retryAfterSeconds;
  }
}

// Wire codes the backend may put in an error body; anything else maps to
// 'HTTP' (mirrors authClient.ts AUTH_ERROR_CODES).
const AUTH_ERROR_CODES = [
  'invalid_email',
  'invalid_code',
  'code_expired',
  'rate_limited',
] as const;

function isAuthErrorCode(value: unknown): value is AuthErrorCode {
  return (
    typeof value === 'string' &&
    (AUTH_ERROR_CODES as readonly string[]).includes(value)
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseRetryAfter(headers: Headers): number | undefined {
  const raw = headers.get('retry-after');
  if (raw === null) return undefined;
  const n = parseInt(raw, 10);
  return isNaN(n) || n < 0 ? undefined : n;
}

function mapErrorResponse(
  status: number,
  bodyText: string,
  headers: Headers,
): AuthError {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch (error) {
    void error;
    parsed = null;
  }
  const code: AuthErrorCode =
    isPlainObject(parsed) && isAuthErrorCode(parsed.error)
      ? parsed.error
      : 'HTTP';
  const opts: { status?: number; retryAfterSeconds?: number } = { status };
  const retryAfter = parseRetryAfter(headers);
  if (retryAfter !== undefined) opts.retryAfterSeconds = retryAfter;
  return new AuthError('auth error: ' + code, code, opts);
}

export function createBackendAuth(
  storage: StorageLike,
  secrets: SecretStore,
  fetchFn: typeof fetch = globalThis.fetch,
): BackendAuth {
  let memorySession: Session | null = null;

  function getBaseUrl(): string | null {
    let raw: string | null;
    try {
      raw = storage.getItem(BACKEND_BASE_URL_KEY);
    } catch (error) {
      void error;
      return null;
    }
    return raw !== null && raw !== '' ? raw : null;
  }

  async function post(
    path: string,
    body: Record<string, string>,
  ): Promise<Response> {
    const base = getBaseUrl();
    if (base === null) throw new Error('no_base_url');
    let res: Response;
    try {
      res = await fetchFn(base + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch (error) {
      void error;
      throw new AuthError('auth request failed', 'NETWORK_ERROR');
    }
    return res;
  }

  async function readText(res: Response): Promise<string> {
    try {
      return await res.text();
    } catch (error) {
      void error;
      return '';
    }
  }

  return {
    getBaseUrl,

    async setBaseUrl(url: string): Promise<void> {
      const trimmed = url.trim();
      let parsed: URL;
      try {
        parsed = new URL(trimmed);
      } catch (error) {
        void error;
        throw new Error('invalid_url');
      }
      // The baseUrl is only ever used for HTTP(S) requests; other schemes
      // are rejected as invalid.
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new Error('invalid_url');
      }
      const normalized = trimmed.replace(/\/+$/, '');
      storage.setItem(BACKEND_BASE_URL_KEY, normalized);
    },

    async requestEmailCode(email: string): Promise<void> {
      const res = await post('/v1/auth/email/code', { email });
      if (res.status < 200 || res.status >= 300) {
        throw mapErrorResponse(res.status, await readText(res), res.headers);
      }
      // 202: body intentionally not read - uniform response, no existence
      // oracle (mirrors authClient.ts).
    },

    async verifyEmailCode(email: string, code: string): Promise<Session> {
      const res = await post('/v1/auth/email/verify', { email, code });
      if (res.status < 200 || res.status >= 300) {
        throw mapErrorResponse(res.status, await readText(res), res.headers);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(await readText(res));
      } catch (error) {
        void error;
        throw new AuthError(
          'invalid verify response body',
          'BAD_RESPONSE',
          { status: res.status },
        );
      }
      if (
        !isPlainObject(parsed) ||
        typeof parsed.token !== 'string' ||
        parsed.token === ''
      ) {
        throw new AuthError(
          'invalid verify response body',
          'BAD_RESPONSE',
          { status: res.status },
        );
      }
      const rawAccountId = parsed.accountId;
      if (
        rawAccountId !== undefined &&
        (typeof rawAccountId !== 'string' || rawAccountId === '')
      ) {
        throw new AuthError(
          'invalid verify response body',
          'BAD_RESPONSE',
          { status: res.status },
        );
      }
      const session: Session =
        rawAccountId === undefined
          ? { token: parsed.token }
          : { token: parsed.token, accountId: rawAccountId };
      // Token goes ONLY into the SecretStore (ADR-023 §4) + memory.
      await secrets.set(SESSION_SECRET_REF, session.token);
      memorySession = session;
      return session;
    },

    async init(): Promise<void> {
      let raw: string | null;
      try {
        raw = await secrets.get(SESSION_SECRET_REF);
      } catch (error) {
        void error;
        raw = null;
      }
      memorySession = raw !== null && raw !== '' ? { token: raw } : null;
    },

    getSession(): Session | null {
      return memorySession;
    },

    async logout(): Promise<void> {
      memorySession = null;
      await secrets.delete(SESSION_SECRET_REF);
    },
  };
}