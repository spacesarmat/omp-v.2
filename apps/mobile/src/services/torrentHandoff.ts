// Magnet handoff to a selected TorrServer instance (plan task 2).
// Mirrors the trust-flow construction from torrserverTrustFlow.pingSource:
// findSource -> getBasicCredentials -> MemoryFingerprintTrustStore seeded from
// the stored tlsFingerprint -> platform.createTransport(trust) -> addTorrent.
// The clientFactory seam keeps the flow testable in plain Node (task 2 tests
// inject a fake); the default factory builds the real TorrServerApiClient over
// the same opts. Console output is TAG-ONLY (errorTag / fixed tags) — messages,
// URLs and upstream data are never logged (ADR-023 hygiene).
//
// Outcome mapping: TorrServerAuthError (401) -> auth_failed so the UI opens the
// existing credentials modal instead of a dead-end banner (trust-flow parity,
// Greptile PR #85 F8); any other throw -> failed with the error message.

import {
  MemoryFingerprintTrustStore,
  SelfSignedUntrustedError,
  TorrServerApiClient,
  TorrServerAuthError,
  TorrServerNetworkError,
  type BasicCredentials,
  type FingerprintTrustStore,
  type HttpTransport,
} from '@omp/torrserver';
import { errorTag } from './errorTag';
import {
  findSource,
  getBasicCredentials,
  getTlsFingerprint,
} from './torrserverCredentials';
import type { TrustFlowInput } from './torrserverTrustFlow';

/** The client slice the handoff needs; TorrServerApiClient satisfies it. */
export interface HandoffClient {
  addTorrent(link: string): Promise<unknown>;
}

/** Transport-construction options handed to the factory (pingSource parity). */
export interface HandoffClientOptions {
  baseUrl: string;
  transport: HttpTransport;
  credentials: BasicCredentials | null;
  trust: FingerprintTrustStore;
}

/** Builds the client for one handoff attempt; tests inject a fake. */
export type HandoffClientFactory = (opts: HandoffClientOptions) => HandoffClient;

/** CodeRabbit PR #92 (Minor): cancellation seam for ONE handoff attempt. The
 * caller creates one attempt-scoped token and invalidates it when the attempt
 * is superseded (detail overlay closed/unmounted, handoff target changed);
 * addMagnetToSource honors it at the FINAL dispatch, after every await inside
 * the service (TLS fingerprint probe, credential read) - a check only before
 * calling the service cannot cover those waits. A cancelled attempt maps to
 * the documented `failed` outcome (fixed string in the UI, ADR-023) without
 * any network dispatch. */
export interface HandoffCancellation {
  isCancelled(): boolean;
}

export type HandoffOutcome =
  | { status: 'added'; info: unknown }
  | { status: 'failed'; message: string }
  /** 401: credentials missing/wrong/revoked - the UI opens the auth modal. */
  | { status: 'auth_failed' }
  /** sourceId is not in the discovery store - nothing to hand off to. */
  | { status: 'no_source' };

function defaultClientFactory(opts: HandoffClientOptions): HandoffClient {
  const client = new TorrServerApiClient(opts);
  return {
    addTorrent: (link: string) => client.addTorrent({ link }),
  };
}

/**
 * Hands a magnet link to a stored TorrServer source through the trust-flow
 * transport construction (credentials from the SecretStore, trust seeded from
 * the confirmed fingerprint). An empty magnet is rejected client-side so it
 * never reaches the network; unknown sources map to `no_source`.
 *
 * CodeRabbit PR #91 Major (ADR-018 Security): the handoff is a state-changing
 * request, so for https sources the observed peer fingerprint must match the
 * stored confirmed fingerprint BEFORE the magnet is dispatched - with or
 * without Basic credentials (the shared transport gate only checks stored
 * fingerprints when credentials ride along). Missing trust, a mismatch and an
 * https probe failure all map to `failed` without any network dispatch; the
 * unauthenticated probing exception stays with the probe flows, not here.
 * CodeRabbit PR #91 Minor: the credential read lives INSIDE the try block, so
 * a rejecting SecretStore maps to the documented `failed` outcome instead of
 * rejecting addMagnetToSource itself.
 * CodeRabbit PR #92 Minor: the optional `cancellation` token is honored at the
 * final dispatch (after the TLS probe and credential waits) so a superseded
 * attempt never sends the magnet; a cancelled attempt maps to `failed`
 * (message `superseded`, log-only - the UI shows fixed strings).
 */
export async function addMagnetToSource(
  input: TrustFlowInput,
  sourceId: string,
  magnet: string,
  clientFactory: HandoffClientFactory = defaultClientFactory,
  cancellation?: HandoffCancellation,
): Promise<HandoffOutcome> {
  if (cancellation?.isCancelled() === true) {
    // Fail fast on an already-superseded attempt: no storage, probe or
    // credential work, and certainly no dispatch.
    console.warn('[omp] magnet handoff: superseded before start');
    return { status: 'failed', message: 'superseded' };
  }
  if (magnet.trim() === '') {
    // Client-side guard: the module client would reject an empty link as
    // BAD_REQUEST anyway; fail before touching storage or the network.
    console.warn('[omp] magnet handoff: empty magnet');
    return { status: 'failed', message: 'empty magnet link' };
  }
  const source = findSource(input.storage, sourceId);
  if (source === null) {
    console.warn('[omp] magnet handoff: unknown source');
    return { status: 'no_source' };
  }
  try {
    const url = new URL(source.baseUrl);
    if (url.protocol === 'https:') {
      const stored = getTlsFingerprint(input.storage, sourceId);
      if (stored === null) {
        throw new SelfSignedUntrustedError(
          'https handoff requires a user-confirmed fingerprint',
        );
      }
      const observed = await input.platform.getPeerFingerprint(source.baseUrl);
      if (observed === null) {
        throw new TorrServerNetworkError('peer fingerprint probe failed');
      }
      if (observed !== stored) {
        throw new SelfSignedUntrustedError(
          'peer fingerprint does not match the stored confirmed fingerprint',
        );
      }
    }
    const credentials: BasicCredentials | null = await getBasicCredentials(
      input.secrets,
      input.storage,
      sourceId,
    );
    // CodeRabbit PR #92 (Minor): honor the cancellation token HERE, at the
    // final dispatch - after the TLS fingerprint probe and the credential
    // read, i.e. after every await inside the service, and before any
    // dispatch-related construction. The screen invalidates the token when
    // the detail overlay closes/unmounts or the handoff target changes, so a
    // superseded attempt must never reach the old source.
    if (cancellation?.isCancelled() === true) {
      console.warn('[omp] magnet handoff: superseded before dispatch');
      return { status: 'failed', message: 'superseded' };
    }
    const trust = new MemoryFingerprintTrustStore();
    const fingerprint = getTlsFingerprint(input.storage, sourceId);
    if (fingerprint !== null) {
      trust.trust(url.hostname, fingerprint);
    }
    const client = clientFactory({
      baseUrl: source.baseUrl,
      transport: input.platform.createTransport(trust),
      credentials,
      trust,
    });
    const info = await client.addTorrent(magnet);
    return { status: 'added', info };
  } catch (error) {
    // A 401 is an auth problem, not a generic failure - the client throws
    // TorrServerAuthError (code AUTH_FAILED); the UI maps it to the
    // credentials modal instead of a dead-end error banner.
    if (error instanceof TorrServerAuthError) {
      console.warn('[omp] magnet handoff: auth failed');
      return { status: 'auth_failed' };
    }
    console.warn('[omp] magnet handoff failed:', errorTag(error));
    return {
      status: 'failed',
      message: error instanceof Error ? error.message : 'request failed',
    };
  }
}