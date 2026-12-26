// TLS fingerprint confirmation for mobile (plan task 10): JS wrapper around
// the OmpTls TurboModule (native OkHttp peer-cert bridge, see
// ./torrent-engine/NativeOmpTls.ts). Provides:
// - getPeerFingerprint(baseUrl): SHA-256 hex fingerprint of the peer public
//   key, null for plaintext/error (UI flow: self_signed -> show fingerprint ->
//   «Доверять» -> store writes tlsFingerprint -> retry through this transport).
// - createMobileHttpTransport(secrets, trust): raw HTTPS transport that PASSES
//   the Authorization header through (unlike the client XHR transport, which
//   strips it), enforces the trust gate fail-closed for self-signed peers with
//   credentials, and reports TlsInfo on every response.
//
// Dependency Control (step 1; evidence collected 2026-12-26):
// Requirement: runtime access to the peer certificate (fingerprint + self-signed
// detection) for arbitrary LAN hosts — no npm library in this stack exposes it.
// | Candidate                     | npm view evidence                                   | Verdict |
// |-------------------------------|-----------------------------------------------------|---------|
// | react-native-ssl-pinning 1.6.0| MIT, mod 2025-07-02, peerDeps react-native:*; README| REJECT: |
// |   (GitHub README checked)     | API is a fetch wrapper with PRE-set pin lists only   | no runtime fingerprint |
// |                               | (fail->logcat->copy flow); OkHttp 3 based, manual    | API; stale OkHttp major |
// |                               | linking (settings.gradle + project dep) = new dep.   | vs RN 0.89's OkHttp 4. |
// | react-native-ssl-manager 2.2.0| MIT, mod 2026-07-21; README: config-driven pins at  | REJECT: |
// |   (GitHub README checked)     | launch (NetworkSecurityConfig+TrustKit), Nitro,      | no runtime peer-cert API;|
// |                               | needs react-native-nitro-modules >= 0.35 = new dep.  | new Nitro dep only. |
// | react-native-tls 0.0.2        | MIT, last publish 2022-05-14 (4+ years stale).       | REJECT: abandoned. |
// | ssl-pin-react-native          | npm 404 (does not exist).                            | REJECT: n/a. |
// | react-native-okhttp           | npm 404 (does not exist).                            | REJECT: n/a. |
// | expo-ssl-trust getCertificateInfo | Expo-module only (config plugin), needs             | REJECT: bare RN 0.89, |
// |   (search result)             | react-native-quick-crypto X509; docs: "no TLS context| no Expo in this app. |
// |                               | in React Native" -> issuerCertificate always absent. |         |
// | react-native-quick-crypto X509| Parses certs only; no TLS context in RN (its docs).  | REJECT: cannot reach |
// |                               |                                                     | peer cert from JS. |
// Decision: NATIVE TurboModule on OkHttp — RN 0.89 Android core already bundles
// OkHttp 4.9.2 (`api(libs.okhttp3)` in ReactAndroid/build.gradle.kts,
// gradle/libs.versions.toml okhttp = "4.9.2"), so `handshake.peerCertificate`
// gives full peer-cert access with ZERO new dependencies (design R2-Q3=b:
// нативный TLS/fingerprint-модуль; Android-only this slice, iOS future —
// docs/superpowers/specs/2026-12-26-mobile-torrserver-design.md).
//
// Security model: self-signed LAN peers need a trust-all handshake verifier;
// the trust DECISION lives here in JS via FingerprintTrustStore
// (assertTransportSecurity parity): credentials + self-signed + untrusted
// fingerprint -> SelfSignedUntrustedError BEFORE any bytes are dispatched.
// Trust-all + CertificatePinner is reserved for self-signed dispatches: the
// observed fingerprint is pinned natively, so a fingerprint change between
// probe and request fails the handshake (TOCTOU-safe, fail-closed).
// CA-valid dispatches ('validated' trust mode) use the platform default
// SSLContext — real certificate-chain validation — so a forged-issuer cert
// fails the handshake before any credentials go out (review fix: trust-all
// must never carry a CA-valid dispatch). Both native clients disable
// redirects, so every 3xx reaches SecureTransport's redirect policy
// (assertSafeRedirect, auth-strip, hop cap) instead of OkHttp following it
// with credentials attached. Plaintext http passes through global fetch
// (no TLS info); no deadline there — mirrors the task-6 fetch default,
// SecureTransport/caller owns timeout policy for http.
//
// `secrets` is intentionally not read here: credentials reach the transport as
// an Authorization header from SecureTransport (which loads them from the
// SecretStore); reading secrets in the raw transport would duplicate the
// credential path and split the trust-gate decision. The parameter is kept for
// the task-13 wiring symmetry (one factory, both stores).

import { TurboModuleRegistry } from 'react-native';
import {
  assertTransportSecurity,
  parseBaseUrl,
  TorrServerNetworkError,
  type FingerprintTrustStore,
  type HttpTransport,
  type SecretStore,
  type TransportRequest,
  type TransportResponse,
  type TlsInfo,
} from '@omp/torrserver';
import type {
  NativeHeader,
  NativeRequestOptions,
  NativeResponse,
  NativeTlsInfo,
  Spec,
} from './torrent-engine/NativeOmpTls';

/** Native module deadline (ms) for probe and request (task-9 review carry-over). */
const DEFAULT_TIMEOUT_MS = 10_000;

// Lazy registry access: the module-scope `getEnforcing` of NativeOmpNsd.ts would
// throw at IMPORT time on platforms without the module (iOS in this slice);
// importing the spec types only (type-only import, erased at runtime) keeps the
// wrapper importable everywhere and fails lazily on first use instead.
let nativeModule: Spec | null = null;
function native(): Spec {
  if (nativeModule === null) {
    nativeModule = TurboModuleRegistry.getEnforcing<Spec>('OmpTls');
  }
  return nativeModule;
}

/**
 * SHA-256 hex fingerprint of the peer public key for an https baseUrl.
 * Returns null for plaintext (http), invalid URLs and any probe failure —
 * callers (discovery/probe UI) treat null as "no fingerprint to confirm".
 */
export async function getPeerFingerprint(baseUrl: string): Promise<string | null> {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  const port = url.port === '' ? 443 : Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  try {
    const info = await native().getPeerFingerprint(url.hostname, port, DEFAULT_TIMEOUT_MS);
    return typeof info.fingerprint === 'string' && info.fingerprint !== '' ? info.fingerprint : null;
  } catch {
    return null;
  }
}

/**
 * Native HTTPS transport for mobile wiring (task 10): passes Authorization
 * through, enforces the self-signed trust gate, reports TlsInfo. See file header
 * for the security model; `secrets` is kept for task-13 wiring symmetry and is
 * intentionally not read (credentials arrive as headers from SecureTransport).
 */
export function createMobileHttpTransport(
  _secrets: SecretStore,
  trust: FingerprintTrustStore,
): HttpTransport {
  return {
    async request(req: TransportRequest): Promise<TransportResponse> {
      const url = parseBaseUrl(req.url); // scheme/host/embedded-creds gate
      if (url.protocol !== 'https:') {
        return fetchPlain(req);
      }
      const hasCredentials = Object.keys(req.headers ?? {}).some(
        (key) => key.toLowerCase() === 'authorization',
      );
      // Probe first: the trust decision needs the live peer certificate.
      const info = await probe(url);
      // Policy parity with SecureTransport's gate (TLS 1.2+, loopback-only
      // http creds are moot here, self-signed+creds need a confirmed
      // fingerprint): throws BEFORE the request is dispatched.
      assertTransportSecurity(url, toTlsInfo(info), { hasCredentials, trust });
      const res = await dispatch(req, url, info);
      return res;
    },
  };
}

async function probe(url: URL): Promise<NativeTlsInfo> {
  const port = url.port === '' ? 443 : Number(url.port);
  try {
    return await native().getPeerFingerprint(url.hostname, port, DEFAULT_TIMEOUT_MS);
  } catch {
    // Fixed message: never echo upstream/host details that could embed secrets.
    throw new TorrServerNetworkError('TLS handshake probe failed');
  }
}

async function dispatch(
  req: TransportRequest,
  url: URL,
  info: NativeTlsInfo,
): Promise<TransportResponse> {
  const headers: NativeHeader[] = Object.entries(req.headers ?? {}).map(([name, value]) => ({
    name,
    value,
  }));
  const options: NativeRequestOptions = {
    method: req.method,
    url: url.toString(),
    headers,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  };
  if (req.body !== undefined) options.body = req.body;
  // Trust mode: self-signed dispatches keep the trust-all handshake with the
  // observed fingerprint pinned (OkHttp CertificatePinner fails the handshake
  // on any change before request bytes, including Authorization, go out —
  // TOCTOU-safe, fail-closed). CA-valid dispatches select the platform default
  // SSLContext (real chain validation) so a forged certificate never reaches
  // the credentials (review fix: trust-all is for self-signed only).
  options.trustMode = info.selfSigned ? 'trustAll' : 'validated';
  if (info.selfSigned) options.pinFingerprint = info.fingerprint;
  let res: NativeResponse;
  try {
    res = await native().request(options);
  } catch {
    throw new TorrServerNetworkError('TorrServer request failed');
  }
  return {
    status: res.status,
    headers: Object.fromEntries(res.headers.map((h) => [h.name.toLowerCase(), h.value])),
    body: res.body,
    tls: toTlsInfo(info),
  };
}

/** Plaintext http: global fetch passthrough, no TLS info (parity task-6). */

/** Greptile PR #85 F15: ~2 MiB response cap (TorrServer answers are small
 * JSON/text; a hostile or broken peer must not OOM the JS heap). */
const MAX_BODY_BYTES = 2 * 1024 * 1024;

/** Normalized href for the redirect comparison; null when unparseable. */
function normalizedHref(value: string): string | null {
  try {
    return new URL(value).href;
  } catch {
    return null;
  }
}

async function fetchPlain(req: TransportRequest): Promise<TransportResponse> {
  let res: Response;
  try {
    res = await fetch(req.url, {
      method: req.method,
      headers: req.headers,
      body: req.body,
    });
  } catch {
    throw new TorrServerNetworkError('TorrServer request failed');
  }
  // Greptile PR #85 F14: RN fetch (whatwg-fetch 3.6.20) has NO redirect
  // option - a 3xx would be followed by the platform, potentially carrying
  // the request to a different host. Fail-closed: when the platform reports
  // the final URL (XHR responseURL) and it differs from the request URL, the
  // response came from somewhere else - reject. An empty responseURL (some
  // RN versions omit it) skips the check; documented degradation until the
  // native plaintext path (OkHttp followRedirects=false) lands.
  if (typeof res.url === 'string' && res.url !== '') {
    const requested = normalizedHref(req.url);
    const actual = normalizedHref(res.url);
    if (requested !== null && actual !== null && actual !== requested) {
      throw new TorrServerNetworkError('TorrServer request redirected');
    }
  }
  // Greptile PR #85 F15 (JS side, best-effort): RN XHR buffers the whole body
  // regardless of headers, so the cap is a pre-check on content-length plus a
  // post-read length check; the native transport caps the read itself.
  const declared = res.headers.get('content-length');
  if (declared !== null && Number(declared) > MAX_BODY_BYTES) {
    throw new TorrServerNetworkError('TorrServer response too large');
  }
  const body = await res.text();
  if (body.length > MAX_BODY_BYTES) {
    throw new TorrServerNetworkError('TorrServer response too large');
  }
  return {
    status: res.status,
    headers: Object.fromEntries(res.headers.entries()),
    body,
  };
}

function toTlsInfo(info: NativeTlsInfo): TlsInfo {
  return { version: info.version, selfSigned: info.selfSigned, fingerprint: info.fingerprint };
}