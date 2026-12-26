// TorrServer self_signed trust flow + credentialed retry (plan task 13).
// Pure orchestration over the module client/transport: the platform pieces
// (native fingerprint probe, native HTTPS transport) are injected so the flow
// is testable in plain Node; the UI wires the real task-10 impls through
// src/platform/trustFlowPlatform.ts.
//
// Flows (ADR-018: trust/credentials only on the explicit user action):
// - self_signed row: probePeerFingerprint -> show fingerprint -> «Доверять»
//   -> trustFingerprintAndRetry writes source.tlsFingerprint and retries via
//   createMobileHttpTransport (trusted fingerprint + Authorization, task 10);
// - auth_required row: saveCredentialsAndRetry persists the password through
//   SecretStore (secretRef; never in StorageLike) and retries the ping.
// The trust store is seeded from the stored source fingerprint (task 10
// report note) and overridden by a freshly confirmed one for the attempt.

import {
  MemoryFingerprintTrustStore,
  TorrServerApiClient,
  TorrServerAuthError,
  type BasicCredentials,
  type FingerprintTrustStore,
  type HttpTransport,
  type SecretStore,
} from '@omp/torrserver';
import type { StorageLike } from './backendAuth';
import {
  findSource,
  getBasicCredentials,
  getTlsFingerprint,
  saveBasicCredentials,
  saveTlsFingerprint,
} from './torrserverCredentials';

/** Platform deps injected by the UI (task 10 native impls in production). */
export interface TrustFlowPlatform {
  /** SHA-256 hex fingerprint of the peer cert; null for plaintext/error. */
  getPeerFingerprint(baseUrl: string): Promise<string | null>;
  /** Raw HTTPS transport enforcing the trust gate (task 10 factory shape). */
  createTransport(trust: FingerprintTrustStore): HttpTransport;
}

export interface TrustFlowInput {
  storage: StorageLike;
  secrets: SecretStore;
  platform: TrustFlowPlatform;
}

export type TrustFlowOutcome =
  | { status: 'connected'; version: string }
  | { status: 'failed'; message: string }
  /** 401: credentials missing/wrong/revoked - the UI opens the auth modal. */
  | { status: 'auth_failed' };

async function pingSource(
  input: TrustFlowInput,
  sourceId: string,
  confirmedFingerprint: string | null,
): Promise<TrustFlowOutcome> {
  const source = findSource(input.storage, sourceId);
  if (source === null) {
    return { status: 'failed', message: 'unknown source' };
  }
  const credentials: BasicCredentials | null = await getBasicCredentials(
    input.secrets,
    input.storage,
    sourceId,
  );
  const trust = new MemoryFingerprintTrustStore();
  const fingerprint =
    confirmedFingerprint ?? getTlsFingerprint(input.storage, sourceId);
  if (fingerprint !== null) {
    trust.trust(new URL(source.baseUrl).hostname, fingerprint);
  }
  try {
    const client = new TorrServerApiClient({
      baseUrl: source.baseUrl,
      transport: input.platform.createTransport(trust),
      credentials,
      trust,
    });
    const status = await client.ping();
    return { status: 'connected', version: status.version };
  } catch (error) {
    // Greptile PR #85 F8: a 401 is an auth problem, not a generic failure -
    // the client throws TorrServerAuthError (code AUTH_FAILED); the UI maps
    // it to the credentials modal instead of a dead-end error banner.
    if (error instanceof TorrServerAuthError) {
      return { status: 'auth_failed' };
    }
    // Fixed-shape message for the UI; upstream details are never echoed to
    // the screen beyond the error class message (no request data inside).
    return {
      status: 'failed',
      message: error instanceof Error ? error.message : 'request failed',
    };
  }
}

/**
 * Probes the peer certificate fingerprint for a baseUrl; null for plaintext
 * (http), invalid URLs and any probe failure — the UI treats null as "no
 * fingerprint to confirm" and keeps the «Доверять» action inert.
 */
export async function probePeerFingerprint(
  platform: TrustFlowPlatform,
  baseUrl: string,
): Promise<string | null> {
  try {
    return await platform.getPeerFingerprint(baseUrl);
  } catch {
    return null;
  }
}

/**
 * «Доверять» action: writes the confirmed fingerprint onto the source record
 * and retries the connection through the injected transport (the trust store
 * carries the confirmed fingerprint, so the self-signed gate passes and
 * Authorization rides along when credentials are stored).
 */
export async function trustFingerprintAndRetry(
  input: TrustFlowInput,
  sourceId: string,
  fingerprint: string,
): Promise<TrustFlowOutcome> {
  saveTlsFingerprint(input.storage, sourceId, fingerprint);
  return pingSource(input, sourceId, fingerprint);
}

/**
 * AuthModal submit: stores the credentials through the SecretStore (password
 * never reaches StorageLike) and retries the connection. A previously stored
 * fingerprint (if any) seeds the trust store, so an already-trusted
 * self-signed source connects with credentials in one step.
 */
export async function saveCredentialsAndRetry(
  input: TrustFlowInput,
  sourceId: string,
  user: string,
  password: string,
): Promise<TrustFlowOutcome> {
  await saveBasicCredentials(input.secrets, input.storage, sourceId, user, password);
  return pingSource(input, sourceId, null);
}