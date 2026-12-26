// TorrServer credential + fingerprint persistence for the mobile UI flows
// (plan task 13). Mirrors the module store's secretRef pattern
// (modules/torrserver/src/discovery/store.ts #applyCredentials): the Basic
// password lives ONLY in the SecretStore (Keystore/Keychain, task 8) under an
// opaque ref; the persisted source record keeps `basicUser` + `secretRef`
// (and the confirmed `tlsFingerprint`), never the password (ADR-023 §4,
// ADR-018: stored only on the explicit user action).
//
// The module store has no update-credentials/update-fingerprint API (its
// addManual path creates/merges records), so this service mutates the same
// StorageLike-backed record list the discovery factory persists under
// TORRSERVER_SOURCES_STORAGE_KEY. Writes are best-effort (same policy as
// torrserverDiscovery writeArray); the secret is written BEFORE the record
// update, so a failed Keystore write leaves no dangling secretRef.

import {
  TorrServerError,
  fallbackSourceId,
  isLoopbackHost,
  type BasicCredentials,
  type SecretStore,
  type TorrServerSource,
} from '@omp/torrserver';
import type { StorageLike } from './backendAuth';
import { TORRSERVER_SOURCES_STORAGE_KEY } from './torrserverDiscovery';

function readSources(storage: StorageLike): TorrServerSource[] {
  let raw: string | null;
  try {
    raw = storage.getItem(TORRSERVER_SOURCES_STORAGE_KEY);
  } catch (error) {
    void error;
    return [];
  }
  if (raw === null || raw === '') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    void error;
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  // Lenient shape guard: corrupt records are dropped here and by the module
  // store's own load() on the next discovery read; the UI flows only need
  // sourceId/baseUrl-bearing records to mutate.
  const sources: TorrServerSource[] = [];
  for (const item of parsed) {
    if (
      typeof item === 'object' &&
      item !== null &&
      typeof (item as TorrServerSource).sourceId === 'string' &&
      typeof (item as TorrServerSource).baseUrl === 'string'
    ) {
      sources.push(item as TorrServerSource);
    }
  }
  return sources;
}

function writeSources(storage: StorageLike, sources: TorrServerSource[]): boolean {
  try {
    storage.setItem(TORRSERVER_SOURCES_STORAGE_KEY, JSON.stringify(sources));
    return true;
  } catch (error) {
    void error;
    return false;
  }
}

// Task 16 carry (task 13 review (2)): lost-update race on the sources key.
// saveBasicCredentials has an await gap (secrets.put) between readSources and
// the write; concurrent saves (two modal submits) interleave and the last
// write wins while the earlier secret leaks. All mutation paths run on ONE
// promise chain: each read-modify-write starts only after the previous one
// settled. saveTlsFingerprint stays synchronous (no await gap -> the
// read-modify-write is atomic under JS single-threading). Residual race,
// documented not guarded: a discovery persistence write landing between this
// module's read and write can still clobber; the window is one synchronous
// setItem, and full cross-module serialization would require a shared write
// queue in the discovery factory (out of task 16 scope).
let sourcesWriteChain: Promise<unknown> = Promise.resolve();

/** The stored record for a source, or null when unknown/corrupt. */
export function findSource(
  storage: StorageLike,
  sourceId: string,
): TorrServerSource | null {
  return (
    readSources(storage).find((source) => source.sourceId === sourceId) ?? null
  );
}

/**
 * Stores the Basic password in the SecretStore under a fresh ref and updates
 * the record (`basicUser` + `secretRef`). Policy parity with the module store:
 * credentials only for https sources or loopback http. The previous secret
 * (if any) is deleted only after the new one is stored AND the record write
 * took effect (task 16 carry, task 13 review (1): a failed record write must
 * not delete the secret the still-stored record points at). Concurrent saves
 * serialize on the module write chain (carry (2), see sourcesWriteChain).
 */
export async function saveBasicCredentials(
  secrets: SecretStore,
  storage: StorageLike,
  sourceId: string,
  user: string,
  password: string,
): Promise<void> {
  const run = sourcesWriteChain.then(() =>
    applyBasicCredentials(secrets, storage, sourceId, user, password),
  );
  sourcesWriteChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function applyBasicCredentials(
  secrets: SecretStore,
  storage: StorageLike,
  sourceId: string,
  user: string,
  password: string,
): Promise<void> {
  const sources = readSources(storage);
  const index = sources.findIndex((source) => source.sourceId === sourceId);
  if (index === -1) {
    throw new Error('torrserver credentials: unknown source ' + sourceId);
  }
  const record = sources[index];
  if (record === undefined) {
    throw new Error('torrserver credentials: unknown source ' + sourceId);
  }
  let url: URL;
  try {
    url = new URL(record.baseUrl);
  } catch (error) {
    void error;
    throw new TorrServerError('BAD_REQUEST', 'source has an invalid baseUrl');
  }
  if (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) {
    throw new TorrServerError(
      'BAD_REQUEST',
      'credentials may only be stored for https sources or loopback http',
    );
  }
  // Fresh ref per credential change (module store parity): removing the old
  // secret must never target the same key as the new one.
  const ref =
    'torrserver-source/' + sourceId + '/password/' + fallbackSourceId();
  await secrets.put(ref, password);
  // CodeRabbit PR #85: re-read the sources after the await gap - a source
  // removal landing mid-save must NOT be resurrected by the stale write
  // (it would orphan the fresh secret and bring back a deleted record).
  const fresh = readSources(storage);
  const freshIndex = fresh.findIndex((source) => source.sourceId === sourceId);
  if (freshIndex === -1) {
    try {
      await secrets.delete(ref);
    } catch (error) {
      void error;
    }
    return;
  }
  const freshRecord = fresh[freshIndex];
  if (freshRecord === undefined) {
    try {
      await secrets.delete(ref);
    } catch (error) {
      void error;
    }
    return;
  }
  freshRecord.basicUser = user;
  // CodeRabbit PR #85 follow-up (thread 5058870574): read the outgoing ref
  // from the FRESH record (after the put await) - the delete must target the
  // ref the record actually held at update time, so a concurrent writer that
  // changed the reference mid-save cannot leave its newer secret orphaned by
  // a stale pre-await snapshot.
  const oldRef = freshRecord.secretRef;
  freshRecord.secretRef = ref;
  fresh[freshIndex] = freshRecord;
  const wrote = writeSources(storage, fresh);
  // Task 16 carry: the old secret is deleted only when the record write
  // took effect - otherwise the stored record still references oldRef and
  // deleting it would orphan the working credentials (the new secret stays
  // stored but unreachable until the next successful save replaces it).
  if (wrote && oldRef !== undefined) {
    await secrets.delete(oldRef);
  }
}

/**
 * Reads the stored credentials for a source; null when the source is unknown,
 * has no stored credentials, or the OS secret store lost the secret. Never
 * logs the password.
 */
export async function getBasicCredentials(
  secrets: SecretStore,
  storage: StorageLike,
  sourceId: string,
): Promise<BasicCredentials | null> {
  const source = findSource(storage, sourceId);
  if (
    source === null ||
    source.secretRef === undefined ||
    source.basicUser === undefined
  ) {
    return null;
  }
  const password = await secrets.get(source.secretRef);
  if (password === undefined) {
    return null;
  }
  return { user: source.basicUser, password };
}

/**
 * Writes the user-confirmed self-signed TLS fingerprint onto the source
 * record (task 10 report: the trust store is populated from this field).
 * Called ONLY from the explicit «Доверять» action (ADR-018).
 */
export function saveTlsFingerprint(
  storage: StorageLike,
  sourceId: string,
  fingerprint: string,
): void {
  const sources = readSources(storage);
  const index = sources.findIndex((source) => source.sourceId === sourceId);
  if (index === -1) {
    throw new Error('torrserver credentials: unknown source ' + sourceId);
  }
  const record = sources[index];
  if (record === undefined) {
    throw new Error('torrserver credentials: unknown source ' + sourceId);
  }
  sources[index] = Object.assign({}, record, { tlsFingerprint: fingerprint });
  writeSources(storage, sources);
}

/** The confirmed fingerprint stored for a source, or null. */
export function getTlsFingerprint(
  storage: StorageLike,
  sourceId: string,
): string | null {
  return findSource(storage, sourceId)?.tlsFingerprint ?? null;
}