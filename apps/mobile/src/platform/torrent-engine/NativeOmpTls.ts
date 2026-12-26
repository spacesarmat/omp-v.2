/**
 * TurboModule Codegen spec for the native TLS fingerprint transport (OmpTls).
 *
 * This file is the Codegen input (RN 0.89, New Architecture): the Android
 * build turns it into the abstract `NativeOmpTlsSpec` Java class that
 * `OmpTlsModule` extends (plan Task 10). The file-name rules are the ones
 * documented in NativeOmpTorrentEngine.ts: codegen's file filter only accepts
 * `Native*` spec files, the generated class name is derived from the file name
 * (`<name>Spec`), and the TurboModule registry name (`OmpTls`, in the
 * `getEnforcing` call below) is independent of the file name. The spec lives
 * in the codegen `jsSrcsDir` (`src/platform/torrent-engine`, see package.json
 * codegenConfig); the task brief's `OmpTlsSpec.ts` name would be rejected by
 * the `Native*` filter, hence `NativeOmpTls.ts` (same deviation note as
 * task 9's NativeOmpNsd.ts).
 *
 * Why native (Dependency Control, see tlsFingerprint.ts header): no npm
 * ssl-pinning library in this stack exposes the peer certificate; React Native
 * 0.89 Android core bundles OkHttp 4.9.2 (`api(libs.okhttp3)` in
 * ReactAndroid/build.gradle.kts), so a small native module using OkHttp's
 * `handshake.certificateChain` gives full peer-cert access with zero new
 * dependencies.
 *
 * Wire format: `getPeerFingerprint` opens one TLS connection to host:port,
 * performs the handshake against a trust-all verifier (the peer may be
 * self-signed; trust decisions happen in JS via FingerprintTrustStore, never
 * here) and returns the peer certificate data. `request` performs the actual
 * HTTP request on the client selected by `trustMode`: 'trustAll' keeps the
 * trust-all handshake and is paired with `pinFingerprint` (self-signed peers;
 * the OkHttp CertificatePinner fails a mismatch before any request bytes,
 * including Authorization, go out); 'validated' (the default when absent)
 * uses the platform default SSLContext, so real certificate-chain validation
 * rejects forged/unknown issuers before credentials are sent. Redirects are
 * disabled on both native clients so every 3xx reaches SecureTransport's
 * redirect policy (assertSafeRedirect, auth-strip, hop cap). Fingerprint =
 * SHA-256 hex of the peer public key (SPKI DER), matching
 * `assertTransportSecurity`'s input.
 */
import type { TurboModule } from 'react-native';
import { TurboModuleRegistry } from 'react-native';

/** Negotiated TLS details for one peer (native handshake -> JS). */
export interface NativeTlsInfo {
  /** Negotiated protocol, e.g. `TLS 1.3` (`handshake.tlsVersion`). */
  version: string;
  /** Peer certificate self-signed (issuer == subject, X.500 encoded). */
  selfSigned: boolean;
  /** SHA-256 hex (lowercase, colon-separated) of the peer public key. */
  fingerprint: string;
}

/** One request header (OkHttp name/value pair -> JS). */
export interface NativeHeader {
  name: string;
  value: string;
}

/** Raw HTTP request for the native OkHttp client. */
export interface NativeRequestOptions {
  method: string;
  url: string;
  headers?: NativeHeader[];
  body?: string;
  /**
   * Peer trust mode for the dispatch. 'trustAll' keeps the trust-all
   * handshake (self-signed LAN peers) and must be paired with
   * `pinFingerprint` (fail-closed via CertificatePinner). 'validated' uses
   * the platform default SSLContext (real certificate-chain validation) for
   * CA-valid peers. Absent -> 'validated' (fail-closed default).
   */
  trustMode?: 'validated' | 'trustAll';
  /**
   * Pinned peer fingerprint (lowercase colon-separated SHA-256). When set, the
   * handshake MUST present this exact certificate or the request fails before
   * any bytes are sent (TOCTOU-safe: fingerprint decision and dispatch are one
   * native call). Omitted -> any certificate accepted, TLS info still returned.
   */
  pinFingerprint?: string;
  /** Socket timeout in ms; 0/absent -> OkHttp default. */
  timeoutMs?: number;
  /**
   * CodeRabbit PR #85: explicit opt-in for plain-HTTP dispatches (LAN http
   * sources). Only an http URL may use it; the native side skips the
   * peer-cert requirement and returns no `tls` map. Absent -> false (https
   * stays fail-closed without a certificate).
   */
  allowPlainHttp?: boolean;
}

/** Raw HTTP response for JS (headers as pairs: OkHttp has no map). */
export interface NativeResponse {
  status: number;
  headers: NativeHeader[];
  body: string;
  /** Absent for plain-HTTP dispatches (no handshake -> no TLS info). */
  tls?: NativeTlsInfo;
}

export interface Spec extends TurboModule {
  /**
   * Opens one TLS connection to host:port and reports the peer certificate.
   * Resolves with the peer TLS info, or rejects on handshake/connect failure.
   */
  getPeerFingerprint(host: string, port: number, timeoutMs: number): Promise<NativeTlsInfo>;
  /** Performs the HTTP request; rejects on dispatch failure. */
  request(options: NativeRequestOptions): Promise<NativeResponse>;
}

export default TurboModuleRegistry.getEnforcing<Spec>('OmpTls');