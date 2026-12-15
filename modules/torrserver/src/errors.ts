/**
 * TorrServer module errors.
 *
 * Security rule: error messages must NEVER contain credentials, Basic-auth
 * headers, TorrServer passwords, fingerprints beyond what the caller already
 * knows, or raw upstream input that may embed secrets.
 */

export type TorrServerErrorCode =
  | 'URL_INVALID'
  | 'INSECURE_TRANSPORT'
  | 'SELF_SIGNED_UNTRUSTED'
  | 'TOO_MANY_REDIRECTS'
  | 'AUTH_FAILED'
  | 'NOT_FOUND'
  | 'BAD_REQUEST'
  | 'BAD_RESPONSE'
  | 'NETWORK'
  | 'TIMEOUT'
  | 'SERVER_ERROR'
  | 'PORT_EXHAUSTED'
  | 'CHECKSUM_MISMATCH';

export class TorrServerError extends Error {
  readonly code: TorrServerErrorCode;

  constructor(code: TorrServerErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'TorrServerError';
    this.code = code;
  }
}

/** Base URL or request URL failed validation (scheme, host, embedded creds). */
export class TorrServerUrlError extends TorrServerError {
  constructor(message: string) {
    super('URL_INVALID', message);
    this.name = 'TorrServerUrlError';
  }
}

/**
 * Credentials would travel over an insecure channel: HTTP on a non-loopback
 * host, or a TLS connection that negotiated < TLS 1.2. The request must NOT
 * be sent.
 */
export class InsecureTransportError extends TorrServerError {
  constructor(message: string) {
    super('INSECURE_TRANSPORT', message);
    this.name = 'InsecureTransportError';
  }
}

/** Self-signed certificate whose fingerprint was not confirmed by the user. */
export class SelfSignedUntrustedError extends TorrServerError {
  constructor(message: string) {
    super('SELF_SIGNED_UNTRUSTED', message);
    this.name = 'SelfSignedUntrustedError';
  }
}

/** Redirect chain exceeded the allowed number of hops. */
export class TooManyRedirectsError extends TorrServerError {
  constructor(message: string) {
    super('TOO_MANY_REDIRECTS', message);
    this.name = 'TooManyRedirectsError';
  }
}

/** Upstream answered 401: credentials missing, wrong, or revoked. */
export class TorrServerAuthError extends TorrServerError {
  constructor(message = 'TorrServer authentication failed (401)') {
    super('AUTH_FAILED', message);
    this.name = 'TorrServerAuthError';
  }
}

/** The request could not be dispatched or the connection failed. */
export class TorrServerNetworkError extends TorrServerError {
  constructor(message = 'TorrServer network failure', options?: { cause?: unknown }) {
    super('NETWORK', message, options);
    this.name = 'TorrServerNetworkError';
  }
}

/** The request exceeded the configured timeout. */
export class TorrServerTimeoutError extends TorrServerError {
  constructor(message = 'TorrServer request timed out', options?: { cause?: unknown }) {
    super('TIMEOUT', message, options);
    this.name = 'TorrServerTimeoutError';
  }
}