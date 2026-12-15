import {
  assertTransportSecurity,
  createBasicAuthHeader,
  type BasicCredentials,
} from './auth.js';
import { TooManyRedirectsError, TorrServerUrlError } from './errors.js';
import { assertSafeRedirect, parseBaseUrl } from './url.js';

/**
 * Negotiated TLS information reported by the platform transport.
 * `version` is absent for plain HTTP; platform adapters (Tauri/WebView/native)
 * fill `selfSigned` and `fingerprint` from the peer certificate.
 */
export interface TlsInfo {
  version?: string;
  selfSigned?: boolean;
  fingerprint?: string;
}

/**
 * Store of user-confirmed self-signed certificate fingerprints.
 * Platform implementations persist confirmations (Keychain/Keystore);
 * the in-memory default loses confirmations on restart by design (v1).
 */
export interface FingerprintTrustStore {
  isTrusted(hostname: string, fingerprint: string): boolean;
  trust(hostname: string, fingerprint: string): void;
}

export class MemoryFingerprintTrustStore implements FingerprintTrustStore {
  private readonly trusted = new Set<string>();

  isTrusted(hostname: string, fingerprint: string): boolean {
    return this.trusted.has(this.key(hostname, fingerprint));
  }

  trust(hostname: string, fingerprint: string): void {
    this.trusted.add(this.key(hostname, fingerprint));
  }

  private key(hostname: string, fingerprint: string): string {
    return `${hostname.toLowerCase()}\u0000${fingerprint}`;
  }
}

export type TransportMethod = 'GET' | 'POST' | 'DELETE';

export interface TransportRequest {
  method: TransportMethod;
  url: string;
  headers?: Record<string, string>;
  body?: string;
  /** Negotiated TLS info for this hop, reported by the platform transport. */
  tls?: TlsInfo;
}

export interface TransportResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  /**
   * Negotiated TLS info for this response, reported by the platform transport.
   * Discovery probes use it to report `self_signed` for unauthenticated
   * requests to self-hosted HTTPS instances (task 1.5).
   */
  tls?: TlsInfo;
}

/**
 * Raw HTTP transport (same shape as the Seerr plan's `HttpTransport`):
 * platform implementations perform the actual request; the security policy
 * lives in `SecureTransport` above it.
 */
export interface HttpTransport {
  request(req: TransportRequest): Promise<TransportResponse>;
}

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const DEFAULT_MAX_REDIRECTS = 3;

export interface SecureTransportOptions {
  transport: HttpTransport;
  /** Basic credentials applied to every request (loopback/LAN policy applies). */
  credentials?: BasicCredentials | null;
  /** Confirmed self-signed fingerprints (see FingerprintTrustStore). */
  trust?: FingerprintTrustStore;
  /** Maximum redirect hops; default 3. */
  maxRedirects?: number;
}

/**
 * Policy-enforcing transport wrapper:
 * - validates every URL (initial and each redirect hop) — http/https only,
 *   non-empty host, no embedded credentials;
 * - applies the credentials/TLS gate (TLS 1.2+, loopback-only HTTP creds,
 *   confirmed fingerprints for self-signed) before each dispatch;
 * - strips `Authorization` on every redirect;
 * - blocks HTTPS-to-HTTP downgrade redirects (loopback exception);
 * - limits redirect chains to `maxRedirects` hops.
 */
export class SecureTransport {
  private readonly opts: SecureTransportOptions;

  constructor(opts: SecureTransportOptions) {
    this.opts = opts;
  }

  async request(req: TransportRequest): Promise<TransportResponse> {
    const maxRedirects = this.opts.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
    let current = parseBaseUrl(req.url);
    const headers: Record<string, string> = { ...req.headers };
    const hasCredentials = this.opts.credentials != null;
    // HTTP header names are case-insensitive: never duplicate an existing
    // auth header regardless of the caller-provided casing (CodeRabbit Major,
    // PR #41 round 13).
    const hasAuthHeader = Object.keys(headers).some(
      (key) => key.toLowerCase() === 'authorization',
    );
    if (hasCredentials && !hasAuthHeader) {
      headers['Authorization'] = createBasicAuthHeader(
        this.opts.credentials as BasicCredentials,
      );
    }

    let hops = 0;
    for (;;) {
      assertTransportSecurity(current, req.tls, {
        hasCredentials,
        trust: this.opts.trust,
      });
      const res = await this.opts.transport.request({
        method: req.method,
        url: current.toString(),
        headers: { ...headers },
        body: req.body,
        tls: req.tls,
      });

      if (!REDIRECT_STATUSES.has(res.status)) {
        return res;
      }
      const location = res.headers['location'] ?? res.headers['Location'];
      if (location === undefined || location === '') {
        return res;
      }
      if (hops >= maxRedirects) {
        throw new TooManyRedirectsError(`redirect chain exceeds ${maxRedirects} hops`);
      }
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        throw new TorrServerUrlError('redirect Location is not a valid URL');
      }
      assertSafeRedirect(current, next);
      current = next;
      // Strip auth headers case-insensitively before the redirect dispatch
      // (CodeRabbit Major, PR #41 round 13): the raw header record preserves
      // the caller-provided casing, so an exact-match delete can leave a
      // differently cased Authorization header to leak to the redirect target.
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === 'authorization') {
          delete headers[key];
        }
      }
      hops += 1;
    }
  }
}