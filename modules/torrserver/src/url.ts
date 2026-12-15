import { InsecureTransportError, TorrServerUrlError } from './errors.js';

/** TorrServer listens on 8090 by default (see TorrServer Integration spec). */
export const DEFAULT_TORRSERVER_PORT = 8090;

const ALLOWED_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:']);

/**
 * Validates a URL for TorrServer use: http/https only, non-empty host, no
 * embedded credentials (SSRF/credential-leak gate; also applied to every
 * redirect hop). Throws without echoing the input (it may contain secrets).
 */
export function assertSafeUrl(url: URL): void {
  if (!ALLOWED_PROTOCOLS.has(url.protocol)) {
    throw new TorrServerUrlError('TorrServer URL must use http or https scheme');
  }
  if (!url.hostname) {
    throw new TorrServerUrlError('TorrServer URL has an empty host');
  }
  if (url.username !== '' || url.password !== '') {
    throw new TorrServerUrlError('TorrServer URL must not embed credentials');
  }
}

/** Parses and validates a TorrServer base URL; applies the default http port. */
export function parseBaseUrl(input: string): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new TorrServerUrlError('TorrServer URL is not a valid absolute URL');
  }
  assertSafeUrl(url);
  if (url.protocol === 'http:' && url.port === '') {
    url.port = String(DEFAULT_TORRSERVER_PORT);
  }
  return url;
}

/**
 * Canonical base URL string without a trailing slash
 * (`http://host:8090/` -> `http://host:8090`).
 */
export function normalizeBaseUrl(input: string): string {
  const url = parseBaseUrl(input);
  let path = url.pathname;
  if (path === '/') {
    path = '';
  } else if (path.endsWith('/')) {
    path = path.slice(0, -1);
  }
  return `${url.protocol}//${url.host}${path}`;
}

/**
 * Loopback hosts per spec: `127.0.0.1` and `::1` (bracketed or not).
 * HTTP (credentials included) is only allowed there; LAN requires HTTPS.
 */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '');
  return host === '127.0.0.1' || host === '::1';
}

/**
 * Validates a redirect target: same scheme/host safety rules as the initial
 * URL, plus no HTTPS-to-HTTP downgrade except to loopback.
 */
export function assertSafeRedirect(current: URL, next: URL): void {
  assertSafeUrl(next);
  if (
    current.protocol === 'https:' &&
    next.protocol === 'http:' &&
    !isLoopbackHost(next.hostname)
  ) {
    throw new InsecureTransportError(
      'HTTPS-to-HTTP redirect is blocked; only loopback targets are allowed',
    );
  }
}

/**
 * Pure stream URL builder: `GET /stream?link=<hash>&index=<fileIndex>&play=`.
 * Uses `encodeURIComponent` for the link (URLSearchParams would encode spaces
 * as `+`). No requests are made; contract-tested against a real instance in
 * the nightly job (plan task 1.3).
 */
export function buildStreamUrl(baseUrl: string | URL, hash: string, fileIndex: number): string {
  if (hash === '') {
    throw new TorrServerUrlError('stream URL requires a non-empty infohash');
  }
  if (!Number.isInteger(fileIndex) || fileIndex < 0) {
    throw new TorrServerUrlError('stream URL requires a non-negative integer fileIndex');
  }
  const base = typeof baseUrl === 'string' ? parseBaseUrl(baseUrl) : baseUrl;
  // TorrServer basePath is '/', so /stream is always root-relative.
  const url = new URL('/stream', base);
  url.search =
    `link=${encodeURIComponent(hash)}&index=${encodeURIComponent(String(fileIndex))}&play=`;
  return url.toString();
}