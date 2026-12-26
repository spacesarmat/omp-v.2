// TorrServer discovery wiring (mobile, plan task 6). Mirrors the client
// precedent apps/client/src/services/torrserverDiscovery.ts: composes the
// module's DiscoveryService with the backend instances provider (ADR-033),
// the HTTP prober transport and the device-local source store; the active
// selection persists the chosen sourceId for the playback wiring.
// Mobile stays self-contained: StorageLike is re-used from backendAuth.ts
// (same shape as networkBindings.ts / settings.ts, no cross-app imports).
// Secrets: the composition root injects the Keystore SecretStore (task 8,
// src/platform/secureStore.ts createSecureSecretStore); without injection the
// factory falls back to an in-memory store (tests / unwired slices).
//
// Security (TorrServer Integration spec): probing is unauthenticated, the
// backend endpoint answer is never auto-connected and the session token is
// read synchronously via auth.getSession() (task 5 contract).

import {
  BackendInstancesProvider,
  DiscoveryService,
  HttpCandidateProber,
  MemoryFingerprintTrustStore,
  TorrServerSourceStore,
  parseBaseUrl,
  probeAll as probeCandidates,
} from '@omp/torrserver';
import type {
  AddManualSourceInput,
  DiscoveredInstance,
  DiscoveryProvider,
  HttpTransport,
  InstancesFetcher,
  ProbeResultKind,
  RenameSourceInput,
  SecretStore,
  SourcePersistence,
  TorrServerSource,
  TransportRequest,
  TransportResponse,
} from '@omp/torrserver';
import type { BackendAuth, StorageLike } from './backendAuth';

export const TORRSERVER_ACTIVE_STORAGE_KEY = 'omp.torrserver.active.v1';
export const TORRSERVER_SOURCES_STORAGE_KEY = 'omp.torrserver.sources.v1';

/** One source's probe verdict; feeds the screen model statuses (task 3). */
export type ProbeResult = ProbeResultKind;

export interface MobileDiscovery {
  store: TorrServerSourceStore;
  service: DiscoveryService;
  /** Restart providers (re-fetch the endpoint) and return the sorted sources. */
  refresh(): Promise<TorrServerSource[]>;
  addManual(input: AddManualSourceInput): Promise<TorrServerSource>;
  /** Parsers+billing task §5.4: passthrough of store.renameSource (name/URL
   * edit of one stored source). */
  renameSource(
    sourceId: string,
    input: RenameSourceInput,
  ): Promise<TorrServerSource>;
  remove(sourceId: string): Promise<void>;
  select(sourceId: string): Promise<void>;
  getActive(): Promise<TorrServerSource | undefined>;
  /** Unauthenticated /echo probe of every stored source, keyed by sourceId. */
  probeAll(): Promise<Record<string, ProbeResult>>;
}

export interface CreateMobileTorrServerDiscoveryOptions {
  auth: BackendAuth;
  storage: StorageLike;
  /**
   * SecretStore override; the composition root (task 16) injects the Keystore
   * impl (`createSecureSecretStore`, src/platform/secureStore.ts). Without it
   * the factory uses an in-memory store (tests / unwired slices).
   */
  secrets?: SecretStore;
  /** Task 9's native mDNS provider slots in here (module contract). */
  extraProviders?: DiscoveryProvider[];
  /** Test seam: fake for the backend instances endpoint fetch. */
  fetcher?: InstancesFetcher;
  /** Test seam: fake for the probe transport. */
  transport?: HttpTransport;
  /**
   * Announcement window (ms) for the bounded search (Greptile PR #85 F3/F13,
   * ADR-018): forwarded to DiscoveryService as `announcementWindowMs`. The
   * composition root (task 16) passes 2000; default 0 keeps the legacy
   * immediate-drain behaviour (tests / unwired slices).
   */
  announcementWindowMs?: number;
}

// --- source persistence (StorageLike-backed, ports the client sample
// apps/client/src/services/torrserverPersistence.ts: fail-safe reads, corrupt
// records dropped, memory cache mirrors writes) -----------------------------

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
  // Same guard as the client sample (CodeRabbit PR #79): a record with an
  // invalid baseUrl would throw inside store addressOf() on the next add.
  try {
    parseBaseUrl(record.baseUrl);
  } catch (error) {
    void error;
    return false;
  }
  return true;
}

function readArray(storage: StorageLike, key: string): TorrServerSource[] {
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

function writeArray(storage: StorageLike, key: string, sources: TorrServerSource[]): void {
  try {
    storage.setItem(key, JSON.stringify(sources));
  } catch (error) {
    void error;
  }
}

function createTorrServerSourcePersistence(storage: StorageLike): SourcePersistence {
  // No memory cache (Greptile PR #85 F4): torrserverCredentials.ts and the
  // auth flow write this same key directly, so a cached array would clobber
  // those writes (last-write-wins). Reads always reflect storage; writes stay
  // best-effort (writeArray swallows failures). Trade-off: a failed persist is
  // no longer masked by stale in-memory state.
  function current(): TorrServerSource[] {
    return readArray(storage, TORRSERVER_SOURCES_STORAGE_KEY);
  }

  function persist(sources: TorrServerSource[]): void {
    writeArray(storage, TORRSERVER_SOURCES_STORAGE_KEY, sources);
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

/** Fallback SecretStore for tests/unwired slices; the composition root
 * injects the Keystore impl (src/platform/secureStore.ts, task 8). */
function createMemorySecretStore(): SecretStore {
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

// --- default probe transport -------------------------------------------------

/**
 * fetch-based HttpTransport for candidate probing (mobile has no Chromium-53
 * limit; the client precedent is XHR-based). NEVER attaches credentials -
 * probes carry no Authorization (user selection attaches them later via
 * SecureTransport). RN fetch exposes no negotiated-TLS info, so `tls` is
 * absent (self-signed detection needs the platform transport, task 9+).
 */
function createFetchTransport(): HttpTransport {
  return {
    async request(req: TransportRequest): Promise<TransportResponse> {
      const res = await fetch(req.url, { method: req.method, headers: req.headers });
      const headers: Record<string, string> = {};
      res.headers.forEach((value, key) => {
        headers[key] = value;
      });
      return { status: res.status, headers, body: await res.text() };
    },
  };
}

// --- candidate mapping -------------------------------------------------------

/** Stored source -> prober candidate (same address/scheme/port as stored). */
function instanceOf(source: TorrServerSource): DiscoveredInstance {
  const url = parseBaseUrl(source.baseUrl);
  const https = url.protocol === 'https:';
  const port = url.port !== '' ? Number(url.port) : https ? 443 : 80;
  return {
    instanceName: source.instanceName,
    host: url.hostname.replace(/^\[|\]$/g, ''),
    port,
    https,
    txt: source.version === undefined ? {} : { version: source.version },
    source: 'probe',
  };
}

// --- factory -----------------------------------------------------------------

export function createMobileTorrServerDiscovery(
  options: CreateMobileTorrServerDiscoveryOptions,
): MobileDiscovery {
  const { auth, storage } = options;
  const store = new TorrServerSourceStore({
    persistence: createTorrServerSourcePersistence(storage),
    secrets: options.secrets ?? createMemorySecretStore(),
  });
  const transport =
    options.transport === undefined ? createFetchTransport() : options.transport;
  const prober = new HttpCandidateProber({ transport });
  const provider = new BackendInstancesProvider({
    // Resolved at request time (Greptile PR #85 F12): the backend URL is
    // user-editable after construction, so a snapshot string would keep
    // probing the old origin. An empty/null origin can only produce a
    // failing fetch, which the provider catches and degrades (token-less
    // start() is a no-op anyway - module contract).
    baseUrl: () => auth.getBaseUrl() ?? '',
    token: () => auth.getSession()?.token ?? null,
    fetcher: options.fetcher,
  });
  const service = new DiscoveryService(
    [provider, ...(options.extraProviders ?? [])],
    prober,
    store,
    { announcementWindowMs: options.announcementWindowMs ?? 0 },
  );

  function readActiveId(): string | null {
    let raw: string | null;
    try {
      raw = storage.getItem(TORRSERVER_ACTIVE_STORAGE_KEY);
    } catch (error) {
      void error;
      return null;
    }
    if (raw === null || raw === '') return null;
    return raw;
  }

  // In-memory active id (client precedent, CodeRabbit PR #79): seeded from
  // storage at creation and updated BEFORE the persistence attempt, so the
  // selection survives storage failures; persistence stays best-effort.
  let activeId: string | null = readActiveId();

  function writeActiveId(sourceId: string | null): void {
    activeId = sourceId;
    try {
      // StorageLike has no removeItem: an empty value reads as "none".
      storage.setItem(
        TORRSERVER_ACTIVE_STORAGE_KEY,
        sourceId === null ? '' : sourceId,
      );
    } catch (error) {
      void error;
    }
  }

  return {
    store,
    service,
    refresh: () =>
      // Restart providers so the backend endpoint is re-fetched on every
      // manual refresh (client precedent: stop() aborts in-flight fetches).
      service
        .stop()
        .then(() => service.start())
        .then(() => service.refresh()),
    addManual: (input: AddManualSourceInput) => store.addManual(input),
    renameSource: (sourceId: string, input: RenameSourceInput) =>
      store.renameSource(sourceId, input),
    remove: (sourceId: string) =>
      store.remove(sourceId).then(() => {
        if (activeId === sourceId) writeActiveId(null);
      }),
    select: (sourceId: string) =>
      store.list().then((sources) => {
        const found = sources.some((source) => source.sourceId === sourceId);
        if (!found) {
          throw new Error('torrserver discovery: unknown source ' + sourceId);
        }
        writeActiveId(sourceId);
      }),
    getActive: () => {
      const id = activeId;
      if (id === null) return Promise.resolve(undefined);
      return store.get(id);
    },
    probeAll: async () => {
      const sources = await store.list();
      const instances = sources.map(instanceOf);
      const results = await probeCandidates(instances, prober);
      const statuses: Record<string, ProbeResult> = {};
      for (let i = 0; i < results.length; i += 1) {
        const source = sources[i];
        const result = results[i];
        if (source !== undefined && result !== undefined) {
          statuses[source.sourceId] = result.result;
        }
      }
      return statuses;
    },
  };
}

/**
 * Task 13 wiring seam for the task 16 composition root: same factory, but the
 * SecretStore is resolved lazily from the platform secure store
 * (src/platform/secureStore.ts, task 8: Keystore/Keychain via
 * react-native-keychain) when it is not injected. The dynamic import keeps
 * this module free of react-native-keychain at load time (the node tests
 * import it directly); with `secrets` injected the helper is behaviour-
 * identical to the factory (asserted in the tests).
 */
export async function createWiredMobileDiscovery(
  options: CreateMobileTorrServerDiscoveryOptions,
): Promise<MobileDiscovery> {
  let secrets = options.secrets;
  if (secrets === undefined) {
    const { createSecureSecretStore } = await import('../platform/secureStore');
    secrets = await createSecureSecretStore();
  }
  let transport = options.transport;
  if (transport === undefined) {
    // Greptile PR #85 F7: production probing must go through the native
    // OkHttp transport so self-signed TLS surfaces as `self_signed` (the
    // fingerprint confirmation flow) instead of degrading to `unreachable`
    // via RN fetch, which exposes no negotiated-TLS info. The dynamic import
    // keeps react-native out of the node test path; an injected `transport`
    // test seam stays untouched (seam-identity asserted in the tests).
    const { createMobileHttpTransport } = await import('../platform/tlsFingerprint');
    transport = createMobileHttpTransport(secrets, new MemoryFingerprintTrustStore());
  }
  return createMobileTorrServerDiscovery({ ...options, secrets, transport });
}