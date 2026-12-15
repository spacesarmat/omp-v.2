import { InsecureTransportError, SelfSignedUntrustedError, TorrServerAuthError } from './errors.js';
import { isLoopbackHost } from './url.js';
import type { FingerprintTrustStore, TlsInfo } from './transport.js';

export interface BasicCredentials {
  user: string;
  password: string;
}

/**
 * Policy: a request that failed with 401 is NEVER retried anonymously —
 * silently dropping credentials would hide auth misconfiguration and probe
 * for unauthenticated endpoints.
 */
export const RETRY_WITHOUT_CREDENTIALS = false;

/**
 * Builds the HTTP Basic header. UTF-8 safe (TorrServer `accs.db` users may
 * contain non-ASCII). The credentials must never be logged by callers.
 */
export function createBasicAuthHeader(credentials: BasicCredentials): string {
  const bytes = new TextEncoder().encode(`${credentials.user}:${credentials.password}`);
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return `Basic ${btoa(binary)}`;
}

/**
 * Parses a negotiated TLS version (`TLS 1.2`, `TLSv1.2`, `1.2`, ...) and
 * compares it against the minimum. Unparseable versions fail closed
 * (rejected), because an unknown version cannot be proven safe.
 */
export function tlsVersionAtLeast(version: string, minMajor = 1, minMinor = 2): boolean {
  const match = /^(?:TLSv?)?\s*(\d+)\.(\d+)$/i.exec(version.trim());
  if (match === null) {
    return false;
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (major !== minMajor) {
    return major > minMajor;
  }
  return minor >= minMinor;
}

export interface TransportSecurityOptions {
  /** Whether the request carries credentials (Basic auth or a token). */
  hasCredentials: boolean;
  /** Confirmed self-signed fingerprints; required when credentials are used. */
  trust?: FingerprintTrustStore;
}

/**
 * Transport security gate (TorrServer Integration spec, task 1.1):
 * - HTTPS: TLS 1.2 minimum; connections that negotiated TLS 1.0/1.1 are
 *   rejected. Self-signed certificates require an explicitly confirmed
 *   fingerprint before credentials are sent (fail closed without a
 *   fingerprint); requests without credentials may reach a self-signed host
 *   (probe reports `self_signed`).
 * - HTTP: credentials are only allowed on loopback (`127.0.0.1`/`::1`);
 *   LAN instances must use HTTPS.
 * Throws before any request is dispatched.
 */
export function assertTransportSecurity(
  url: URL,
  tls: TlsInfo | undefined,
  opts: TransportSecurityOptions,
): void {
  if (url.protocol === 'https:') {
    if (tls?.version !== undefined && !tlsVersionAtLeast(tls.version)) {
      throw new InsecureTransportError(
        'TLS 1.2 or higher is required; the negotiated version was rejected',
      );
    }
    if (tls?.selfSigned === true && opts.hasCredentials) {
      const fingerprint = tls.fingerprint;
      if (fingerprint === undefined || fingerprint === '') {
        throw new InsecureTransportError(
          'self-signed certificate without a fingerprint cannot be trusted for credentials',
        );
      }
      if (opts.trust === undefined || !opts.trust.isTrusted(url.hostname, fingerprint)) {
        throw new SelfSignedUntrustedError(
          'self-signed certificate fingerprint was not confirmed by the user',
        );
      }
    }
    return;
  }
  if (opts.hasCredentials && !isLoopbackHost(url.hostname)) {
    throw new InsecureTransportError(
      'credentials over HTTP are only allowed on loopback hosts; use HTTPS for LAN instances',
    );
  }
}

/** Maps an upstream status to an auth error; 401 -> TorrServerAuthError. */
export function classifyAuthFailure(status: number): void {
  if (status === 401) {
    throw new TorrServerAuthError();
  }
}