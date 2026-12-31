// Backend-auth client (plan task 5). Mirrors the wire contract of
// apps/client/src/auth/authClient.ts: POST /v1/auth/email/code and
// POST /v1/auth/email/verify (fetch + JSON; mobile has no Chromium-53
// limit), typed error codes verified against the backend (backend/internal/
// auth). Mobile stays self-contained: StorageLike is re-declared here with
// the same shape as apps/client/src/settings/settings.ts (no cross-app
// imports), same pattern as networkBindings.ts. SecretStore is imported
// from @omp/torrserver (modules/torrserver/src/discovery/store.ts) so the
// Keystore impl (task 8) and discovery share one contract: put/get/delete
// with get returning string | undefined.
//
// Security (ADR-018 / ADR-023 §4, binding): the session token goes ONLY
// into the SecretStore under SESSION_SECRET_REF (Keystore/Keychain; the
// real impl is task 8, wiring task 13) and into in-memory state - NEVER
// into StorageLike. baseUrl is non-secret and lives in StorageLike under
// BACKEND_BASE_URL_KEY. getSession() is sync so provider token-getters
// (task 6: () => auth.getSession()?.token ?? null) stay synchronous.

import type { SecretStore } from '@omp/torrserver';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  /** Optional adapter signal that a preload read failed for this key. */
  preFailures?: (key: string) => boolean;
  /** Optional awaited durable write (used for the logout safety marker). */
  setItemAsync?: (key: string, value: string) => Promise<void>;
  /** Optional awaited durable delete (used after the WP5 history import). */
  removeItemAsync?: (key: string) => Promise<void>;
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
/** Legacy separate account-id slot; read for migration, cleared on writes. */
export const ACCOUNT_ID_SECRET_REF = 'omp.backend.accountId.v1';
/** Non-secret marker: credentials must be erased before any restore. */
export const SESSION_RESET_KEY = 'omp.backend.sessionReset.v1';

const SESSION_RECORD_PREFIX = 'omp-session-v1:';

// One atomic SecretStore record for token + accountId bound to its issuing
// base URL (CodeRabbit PR #106): a single put either replaces the whole
// session or leaves the old record intact, so a failed write cannot leave a
// restorable mixed/partial session, and a session issued by one backend can
// never be restored or sent against another backend URL.
function encodeStoredSession(session: Session, baseUrl: string): string {
  return (
    SESSION_RECORD_PREFIX + JSON.stringify({ ...session, baseUrl })
  );
}

interface DecodedSession {
  session: Session;
  /** Issuing base URL of the session. */
  baseUrl: string;
}

function decodeStoredSession(
  raw: string | undefined,
): DecodedSession | null {
  if (raw === undefined || raw === '') return null;
  if (raw.startsWith(SESSION_RECORD_PREFIX)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.slice(SESSION_RECORD_PREFIX.length));
    } catch (error) {
      void error;
      return null;
    }
    if (
      !isPlainObject(parsed) ||
      typeof parsed.token !== 'string' ||
      parsed.token === '' ||
      typeof parsed.accountId !== 'string' ||
      parsed.accountId === '' ||
      typeof parsed.baseUrl !== 'string' ||
      parsed.baseUrl === ''
    ) {
      return null;
    }
    return {
      session: { token: parsed.token, accountId: parsed.accountId },
      baseUrl: parsed.baseUrl,
    };
  }
  // CodeRabbit PR #106: a legacy plain-token record (pre single-record
  // sessions) has no issuing URL, so it cannot be bound to a backend. Fail
  // closed: init() clears it instead of restoring it against whatever URL is
  // saved now.
  return null;
}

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

// --- backend base-URL validation (Greptile PR #85 F16) -----------------------
// Self-contained mirror of apps/client/src/config/backendConfig.ts
// isValidBaseUrl (mobile is deliberately self-contained - no cross-app
// imports; same pattern as StorageLike above). Rules: max 2048 chars; no
// '?', '#' (would swallow the appended /v1/... path), no '@'/'\\' (userinfo
// authority confusion - WHATWG resolves the REAL host after the LAST '@', so
// a private-looking userinfo prefix would validate as "private" yet send the
// Bearer session to a public host in cleartext); http(s) only; https:// on any
// host; plaintext http only on loopback or RFC1918 private LAN (ADR-032
// parity: the self-hosted backend runs on the user's home network).

const BACKEND_URL_VALUE_MAX_LEN = 2048;
const BACKEND_URL_RE = /^https?:\/\/[^\s]+$/;
const LOOPBACK_HOSTS: string[] = ['localhost', '127.0.0.1', '::1', '[::1]'];

/** Strict dotted-quad IPv4 (no leading zeros); RFC1918 ranges only. */
function isPrivateLanHost(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  const octets: number[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part === undefined || part.length === 0 || part.length > 3) return false;
    for (let c = 0; c < part.length; c += 1) {
      const ch = part.charAt(c);
      if (ch < '0' || ch > '9') return false;
    }
    if (part.length > 1 && part.charAt(0) === '0') return false;
    const value = Number(part);
    if (value > 255) return false;
    octets.push(value);
  }
  const a = octets[0];
  const b = octets[1];
  if (a === 10) return true;
  if (a === 192 && b === 168) return true;
  return a === 172 && b !== undefined && b >= 16 && b <= 31;
}

/** Authority host of an absolute URL (bracketed IPv6 kept as-is). */
function extractHost(value: string): string | undefined {
  const schemeSep = value.indexOf('://');
  if (schemeSep < 0) return undefined;
  const rest = value.slice(schemeSep + 3);
  let end = rest.length;
  if (rest.startsWith('[')) {
    const bracketEnd = rest.indexOf(']');
    if (bracketEnd !== -1) end = bracketEnd + 1;
  } else {
    const colon = rest.indexOf(':');
    if (colon !== -1 && colon < end) end = colon;
  }
  const slash = rest.indexOf('/');
  if (slash !== -1 && slash < end) end = slash;
  const host = rest.slice(0, end);
  return host === '' ? undefined : host;
}

function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.indexOf(host) !== -1;
}

function isValidBaseUrl(value: string): boolean {
  if (typeof value !== 'string' || value.length > BACKEND_URL_VALUE_MAX_LEN) {
    return false;
  }
  if (value.indexOf('?') !== -1 || value.indexOf('#') !== -1) return false;
  if (value.indexOf('@') !== -1 || value.indexOf('\\') !== -1) return false;
  if (!BACKEND_URL_RE.test(value)) return false;
  const host = extractHost(value);
  if (host === undefined) return false;
  // CodeRabbit PR #85 Doyp: reject malformed ports (:notaport, :70000) so a
  // port typo cannot silently replace a working configuration.
  const port = extractPort(value);
  if (port !== undefined && (port < 1 || port > 65535)) return false;
  if (value.indexOf('https://') === 0) return true;
  return isLoopbackHost(host) || isPrivateLanHost(host);
}

/** Port from an absolute URL, or undefined when absent or non-numeric. */
function extractPort(value: string): number | undefined {
  const schemeSep = value.indexOf('://');
  if (schemeSep < 0) return undefined;
  const rest = value.slice(schemeSep + 3);
  let authorityEnd = rest.length;
  const slash = rest.indexOf('/');
  if (slash !== -1 && slash < authorityEnd) authorityEnd = slash;
  const authority = rest.slice(0, authorityEnd);
  if (authority.startsWith('[')) {
    const bracketEnd = authority.indexOf(']');
    if (bracketEnd === -1) return undefined;
    const after = authority.slice(bracketEnd + 1);
    if (after.startsWith(':')) {
      const n = Number(after.slice(1));
      return Number.isFinite(n) ? n : undefined;
    }
    return undefined;
  }
  const colon = authority.lastIndexOf(':');
  if (colon === -1) return undefined;
  const n = Number(authority.slice(colon + 1));
  return Number.isFinite(n) ? n : undefined;
}

export function createBackendAuth(
  storage: StorageLike,
  secrets: SecretStore,
  fetchFn: typeof fetch = globalThis.fetch,
): BackendAuth {
  let memorySession: Session | null = null;
  // CodeRabbit PR #106: the base URL that issued memorySession. A session is
  // valid only while the current base URL is still that URL.
  let memoryBaseUrl: string | null = null;
  // CodeRabbit PR #85: base-URL generation - every accepted setBaseUrl bumps
  // it, so a verifyEmailCode started against an older URL can never persist a
  // token issued by that (old) URL after the user switched endpoints.
  let baseUrlGeneration = 0;
  // CodeRabbit PR #85 follow-up (thread 5058870571): serialize every mutation
  // of the session secret slot (verify persists, stale cleanup get+delete,
  // logout deletes) so a stale cleanup can never interleave its get+delete
  // with a newer verify's put and delete the newer token.
  let secretOps: Promise<unknown> = Promise.resolve();
  // Bumped on every committed session change (verify publish, logout) so an
  // init() restore queued earlier cannot overwrite a newer session.
  let sessionEpoch = 0;
  function runSecretOp<T>(op: () => Promise<T>): Promise<T> {
    const run = secretOps.then(op, op);
    secretOps = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  let sessionResetCleared = false;

  function isSessionResetPending(): boolean {
    if (sessionResetCleared) return false;
    try {
      // Greptile PR #106 P1: a failed preload read is not "marker absent".
      if (storage.preFailures?.(SESSION_RESET_KEY) === true) return true;
      return storage.getItem(SESSION_RESET_KEY) === '1';
    } catch (error) {
      void error;
      // Fail closed when the marker cannot be read.
      return true;
    }
  }

  async function markSessionReset(): Promise<void> {
    if (storage.setItemAsync !== undefined) {
      await storage.setItemAsync(SESSION_RESET_KEY, '1');
    } else {
      storage.setItem(SESSION_RESET_KEY, '1');
    }
    sessionResetCleared = false;
  }

  async function clearSessionResetMarker(): Promise<void> {
    if (sessionResetCleared) return;
    if (!isSessionResetPending()) {
      sessionResetCleared = true;
      return;
    }
    if (storage.setItemAsync !== undefined) {
      await storage.setItemAsync(SESSION_RESET_KEY, '');
    } else {
      storage.setItem(SESSION_RESET_KEY, '');
    }
    sessionResetCleared = true;
  }

  function getBaseUrl(): string | null {
    let raw: string | null;
    try {
      raw = storage.getItem(BACKEND_BASE_URL_KEY);
    } catch (error) {
      void error;
      return null;
    }
    if (raw === null || raw === '') return null;
    // CodeRabbit PR #85 Doym: a URL saved before the write-time restriction
    // (e.g. a public http://) must not bypass current policy when restored.
    return isValidBaseUrl(raw) ? raw : null;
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
      // Greptile PR #85 F16: strict validation before persisting - the old
      // `new URL()` check accepted userinfo (@evil.com), query/fragment
      // suffixes, oversized values and cleartext http to ANY host (the Bearer
      // session would travel in the clear to a public target).
      if (!isValidBaseUrl(trimmed)) {
        throw new Error('invalid_url');
      }
      const normalized = trimmed.replace(/\/+$/, '');
      const previous = getBaseUrl();
      storage.setItem(BACKEND_BASE_URL_KEY, normalized);
      // CodeRabbit PR #85 EX38/EfXw: advance the generation only when the
      // saved address actually changed. Saving the same address during a
      // pending verification must not fail it with stale_verification.
      if (previous === normalized) return;
      baseUrlGeneration += 1;
      // CodeRabbit PR #106: a session issued by the old backend must never be
      // sent to the new one. Drop the in-memory session of the old backend now;
      // persisted records carry their issuing URL, so a later init() refuses a
      // mismatch and clears the stale record.
      sessionEpoch += 1;
      memorySession = null;
      memoryBaseUrl = null;
      // CodeRabbit PR #106: also clear the persisted record of the old backend
      // on the serialized secret chain (only when a previous backend URL
      // existed). Not awaited: setBaseUrl must not block behind an in-flight
      // verify/restore. A failed delete is harmless - bound records are refused
      // at another URL anyway.
      if (previous !== null) {
        void runSecretOp(async () => {
          try {
            await secrets.delete(SESSION_SECRET_REF);
            await secrets.delete(ACCOUNT_ID_SECRET_REF);
          } catch (error) {
            void error;
          }
        });
      }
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
      // CodeRabbit PR #85: capture the base-URL generation BEFORE the request;
      // every await point re-checks it, so a setBaseUrl landing mid-verify
      // supersedes this run (the token would belong to the old endpoint).
      const generation = baseUrlGeneration;
      // CodeRabbit PR #106: the session is bound to the URL that issued it.
      const issuingBaseUrl = getBaseUrl();
      const stale = () => new Error('stale_verification');
      const res = await post('/v1/auth/email/verify', { email, code });
      if (generation !== baseUrlGeneration) throw stale();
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
      // Token goes ONLY into the SecretStore (ADR-023 §4) + memory. The whole
      // persist + stale-cleanup section runs on the serialized secret-op chain
      // (CodeRabbit PR #85 follow-up): a newer verify's put can never land
      // between this cleanup's get and delete.
      const dropStaleSession = async (encoded: string): Promise<void> => {
        // Drop the session ONLY if it is still ours (a newer verify may have
        // replaced the slot), then fail closed - the old endpoint's token
        // must not become the session.
        for (let attempt = 0; ; attempt += 1) {
          try {
            const current = await secrets.get(SESSION_SECRET_REF);
            if (current === encoded) {
              await secrets.delete(SESSION_SECRET_REF);
              await secrets.delete(ACCOUNT_ID_SECRET_REF);
            }
            break;
          } catch (error) {
            void error;
            // Best-effort cleanup with one retry; the stale throw below is
            // the authoritative outcome either way. A persistent storage
            // failure can leave the stale token until the next successful
            // write/delete of the slot.
            if (attempt >= 1) break;
          }
        }
      };
      if (generation !== baseUrlGeneration || issuingBaseUrl === null) throw stale();
      return runSecretOp(async () => {
        // Persist token + accountId + issuing URL as one atomic record. If the
        // put rejects, the previous record (if any) stays intact; no
        // partial/mixed pair is written. The old separate account-id slot is
        // no longer authoritative.
        const encoded = encodeStoredSession(session, issuingBaseUrl);
        await secrets.put(SESSION_SECRET_REF, encoded);
        try {
          await secrets.delete(ACCOUNT_ID_SECRET_REF);
        } catch (error) {
          void error;
          // Legacy slot is ignored once the combined record exists; logout
          // retries its deletion.
        }
        if (generation !== baseUrlGeneration) {
          await dropStaleSession(encoded);
          throw stale();
        }
        await clearSessionResetMarker();
        // Greptile PR #106 P1: the awaited marker clear can overlap a backend
        // URL change; do not publish the old backend's session.
        if (generation !== baseUrlGeneration) {
          await dropStaleSession(encoded);
          throw stale();
        }
        sessionEpoch += 1;
        memorySession = session;
        memoryBaseUrl = issuingBaseUrl;
        return session;
      });
    },

    async init(): Promise<void> {
      // CodeRabbit PR #85 Doyu: capture the base URL in effect when
      // restoration began; if setBaseUrl() changes it before the SecretStore
      // read resolves, this backend's token must not become the session for a
      // different URL.
      const baseUrl = getBaseUrl();
      // Greptile PR #106: read token + account id in the same serialized
      // secret-op as verification/logout, and skip publishing if a newer
      // session change landed since this restore began. Otherwise a restore
      // overlapping verify could pair one account's token with another's id.
      const restoreEpoch = sessionEpoch;
      await runSecretOp(async () => {
        if (restoreEpoch !== sessionEpoch) return;
        // Read the marker inside the queue so a queued logout/verify marker
        // update is observed before restoring.
        const resetPending = isSessionResetPending();
        if (resetPending) {
          // A previous logout failed to erase credentials: never restore it.
          // Retry the deletion; keep the marker until both deletes succeed.
          memorySession = null;
          memoryBaseUrl = null;
          try {
            await secrets.delete(SESSION_SECRET_REF);
            await secrets.delete(ACCOUNT_ID_SECRET_REF);
            await clearSessionResetMarker();
          } catch (error) {
            void error;
          }
          return;
        }
        let raw: string | undefined;
        try {
          raw = await secrets.get(SESSION_SECRET_REF);
        } catch (error) {
          void error;
          raw = undefined;
        }
        const currentBaseUrl = getBaseUrl();
        if (baseUrl !== null && baseUrl !== currentBaseUrl) {
          // CodeRabbit PR #106: the base URL changed while the restore was
          // pending; the stored session belongs to the old URL. Fail closed
          // and clear it so it cannot be restored against another backend.
          memorySession = null;
          memoryBaseUrl = null;
          try {
            await secrets.delete(SESSION_SECRET_REF);
            await secrets.delete(ACCOUNT_ID_SECRET_REF);
          } catch (error) {
            void error;
          }
          return;
        }
        if (restoreEpoch !== sessionEpoch) return;
        const decoded = decodeStoredSession(raw);
        // CodeRabbit PR #106: a record issued by another backend URL (or a
        // legacy unbound record) is not restorable here; fail closed and clear
        // it like a corrupt record.
        if (decoded === null || decoded.baseUrl !== currentBaseUrl) {
          memorySession = null;
          memoryBaseUrl = null;
          if (raw !== undefined && raw !== '') {
            // Incomplete/corrupt stored session (e.g. legacy token-only):
            // clear it so the next launch / screen starts signed out.
            try {
              await secrets.delete(SESSION_SECRET_REF);
              await secrets.delete(ACCOUNT_ID_SECRET_REF);
            } catch (error) {
              void error;
              try {
                await markSessionReset();
              } catch (markError) {
                void markError;
              }
            }
          }
          return;
        }
        memorySession = decoded.session;
        memoryBaseUrl = currentBaseUrl;
      });
    },

    getSession(): Session | null {
      // CodeRabbit PR #106: a session is valid only for its issuing URL.
      if (memorySession !== null && memoryBaseUrl !== getBaseUrl()) return null;
      return memorySession;
    },

    async logout(): Promise<void> {
      // Serialized with verify persists/cleanups and init restores (CodeRabbit
      // PR #85 follow-up, Greptile PR #106): a delete can never interleave with
      // a newer put, and an older queued restore cannot publish after logout.
      await runSecretOp(async () => {
        // Durable marker inside the queue: even if secret deletion fails,
        // later init() must not restore retained credentials until deletion
        // succeeds, and an in-flight verify cannot clear this marker after it
        // is written. A marker write failure aborts before any state change.
        await markSessionReset();
        sessionEpoch += 1;
        memorySession = null;
        memoryBaseUrl = null;
        try {
          await secrets.delete(SESSION_SECRET_REF);
          await secrets.delete(ACCOUNT_ID_SECRET_REF);
          await clearSessionResetMarker();
          memorySession = null;
          memoryBaseUrl = null;
        } catch (error) {
          memorySession = null;
          memoryBaseUrl = null;
          // Marker stays set; the caller must not treat logout as completed.
          throw error;
        }
      });
    },
  };
}