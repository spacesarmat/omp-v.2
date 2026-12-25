// TorrServer source persistence adapters (ADR-033 discovery settings slice,
// plan task 1). Device-local source records live in localStorage under a
// versioned key, mirroring the sessionStore fail-safe pattern: unreadable,
// corrupt or throwing storage degrades to defaults without ever throwing
// (private-mode WebViews). Secrets stay in memory for this slice - the OS
// secret store wiring lands with the credentials UI (out of scope).
//
// Chromium 53 baseline: no optional chaining, no nullish coalescing, no
// spread (repo rule, sessionStore.ts precedent).

import { parseBaseUrl, type SecretStore, type SourcePersistence, type TorrServerSource } from '@omp/torrserver';
import type { StorageLike } from '../settings/settings';

export const TORRSERVER_SOURCES_STORAGE_KEY = 'omp.torrserver.sources.v1';

export interface CreateTorrServerSourcePersistenceOptions {
  storage?: StorageLike;
  key?: string;
}

const DISCOVERY_KINDS = ['manual', 'mdns', 'loopback'];
const SOURCE_KINDS = ['local', 'lan', 'cloud'];

function isSource(value: unknown): value is TorrServerSource {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  if (
    typeof record.sourceId !== 'string' ||
    record.sourceId === '' ||
    typeof record.baseUrl !== 'string' ||
    record.baseUrl === ''
  ) {
    return false;
  }
  // Review MINOR-4: junk that passes a shallow guard survives TTL pruning
  // forever (NaN lastSeenAt never compares stale) or renders raw i18n keys
  // (unknown discovery value) - validate the enum/number fields too.
  if (typeof record.lastSeenAt !== 'number' || !isFinite(record.lastSeenAt)) {
    return false;
  }
  if (
    typeof record.discovery !== 'string' ||
    DISCOVERY_KINDS.indexOf(record.discovery) === -1
  ) {
    return false;
  }
  if (typeof record.kind !== 'string' || SOURCE_KINDS.indexOf(record.kind) === -1) {
    return false;
  }
  // CodeRabbit PR #79: a record with baseUrl "not-a-url" passes the shallow
  // guard above, and the NEXT valid manual addition then throws inside
  // addressOf() (store.ts new URL(source.baseUrl)) - the user is locked out
  // of adding sources until the corrupt record is removed. Validate the URL
  // with the existing parseBaseUrl() validator and discard invalid records
  // during loading, as the persistence fallback promises.
  try {
    parseBaseUrl(record.baseUrl);
  } catch (error) {
    void error;
    return false;
  }
  return true;
}

function readArray(storage: StorageLike | undefined, key: string): TorrServerSource[] {
  if (storage === undefined) return [];
  let raw: string | null;
  try {
    raw = storage.getItem(key);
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
  const sources: TorrServerSource[] = [];
  for (const item of parsed) {
    if (isSource(item)) sources.push(item);
  }
  return sources;
}

function writeArray(storage: StorageLike | undefined, key: string, sources: TorrServerSource[]): boolean {
  if (storage === undefined) return false;
  try {
    storage.setItem(key, JSON.stringify(sources));
    return true;
  } catch (error) {
    void error;
    return false;
  }
}

/**
 * localStorage-backed SourcePersistence. When storage is unavailable the
 * adapter keeps records in memory for the process lifetime only (writes
 * "succeed" without persisting - callers that care surface it via getAll).
 */
export function createTorrServerSourcePersistence(
  options: CreateTorrServerSourcePersistenceOptions,
): SourcePersistence {
  const storage = options.storage;
  const key =
    options.key === undefined ? TORRSERVER_SOURCES_STORAGE_KEY : options.key;
  let memory: TorrServerSource[] | null = null;

  function current(): TorrServerSource[] {
    if (memory !== null) return memory;
    memory = readArray(storage, key);
    return memory;
  }

  function persist(sources: TorrServerSource[]): void {
    memory = sources;
    writeArray(storage, key, sources);
  }

  return {
    getAll: () => Promise.resolve(current().slice()),
    put: (record: TorrServerSource) => {
      const sources = current().slice();
      const index = sources.findIndex((source) => source.sourceId === record.sourceId);
      if (index === -1) {
        sources.push(record);
      } else {
        sources[index] = record;
      }
      persist(sources);
      return Promise.resolve();
    },
    delete: (sourceId: string) => {
      const sources = current().slice();
      persist(sources.filter((source) => source.sourceId !== sourceId));
      return Promise.resolve();
    },
  };
}

/** In-memory SecretStore (Map-backed). OS secret store: later slice. */
export function createMemorySecretStore(): SecretStore {
  const map = new Map<string, string>();
  return {
    put: (ref: string, secret: string) => {
      map.set(ref, secret);
      return Promise.resolve();
    },
    get: (ref: string) => Promise.resolve(map.get(ref)),
    delete: (ref: string) => {
      map.delete(ref);
      return Promise.resolve();
    },
  };
}