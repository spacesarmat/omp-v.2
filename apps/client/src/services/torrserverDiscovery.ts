// TorrServer discovery wiring (ADR-033 discovery settings slice, plan task
// 3): composes the module's DiscoveryService with the backend instances
// provider (ADR-033 endpoint), the XHR prober transport and the device-local
// source store. Active selection persists the chosen sourceId for the future
// playback wiring.
//
// Chromium 53 baseline: no optional chaining, no nullish coalescing, no
// async/await; Promise .then chains (repo rule).

import {
  BackendInstancesProvider,
  DiscoveryService,
  HttpCandidateProber,
  TorrServerSourceStore,
  type AddManualSourceInput,
  type HttpTransport,
  type InstancesFetcher,
  type TorrServerSource,
} from '@omp/torrserver';
import type { StorageLike } from '../settings/settings';
import type { Platform } from '../platform/platform';
import type { BackendServices } from './backend';
import { createMemorySecretStore, createTorrServerSourcePersistence } from './torrserverPersistence';
import { createTorrServerHttpTransport } from './torrserverTransport';

export const TORRSERVER_ACTIVE_STORAGE_KEY = 'omp.torrserver.active.v1';

export interface TorrServerDiscovery {
  store: TorrServerSourceStore;
  service: DiscoveryService;
  /** Restart providers (re-fetch the endpoint) and return the sorted sources. */
  refresh(): Promise<TorrServerSource[]>;
  addManual(input: AddManualSourceInput): Promise<TorrServerSource>;
  remove(sourceId: string): Promise<void>;
  select(sourceId: string): Promise<void>;
  getActive(): Promise<TorrServerSource | undefined>;
}

export interface CreateTorrServerDiscoveryOptions {
  services: BackendServices;
  storage?: StorageLike;
  platform: Platform;
  fetcher?: InstancesFetcher;
  transport?: HttpTransport;
}

export function createTorrServerDiscovery(
  options: CreateTorrServerDiscoveryOptions,
): TorrServerDiscovery {
  const services = options.services;
  const persistence = createTorrServerSourcePersistence({ storage: options.storage });
  const store = new TorrServerSourceStore({
    persistence,
    secrets: createMemorySecretStore(),
  });
  const transport =
    options.transport === undefined ? createTorrServerHttpTransport({}) : options.transport;
  const prober = new HttpCandidateProber({ transport });
  const provider = new BackendInstancesProvider({
    baseUrl: services.config.get().baseUrl,
    token: () => {
      const session = services.session.get();
      return session === null ? null : session.token;
    },
    fetcher: options.fetcher,
  });
  const service = new DiscoveryService([provider], prober, store, {
    // TorrServer never runs on the TV itself; loopback probing is a
    // desktop/mobile concern (ADR-018).
    includeLoopback: options.platform !== 'tv',
  });

  function readActiveId(): string | null {
    if (options.storage === undefined) return null;
    let raw: string | null;
    try {
      raw = options.storage.getItem(TORRSERVER_ACTIVE_STORAGE_KEY);
    } catch (error) {
      void error;
      return null;
    }
    if (raw === null || raw === '') return null;
    return raw;
  }

  // In-memory active source id (CodeRabbit PR #79): the source store already
  // has a memory fallback, the active selection did not - without storage or
  // on a failed write, select() resolved but getActive() returned undefined.
  // The id is seeded from storage at creation and updated on every
  // select/remove BEFORE attempting persistence, so the selection survives
  // storage failures; persistence remains best-effort as before.
  let activeId: string | null = readActiveId();

  function writeActiveId(sourceId: string | null): void {
    activeId = sourceId;
    if (options.storage === undefined) return;
    try {
      if (sourceId === null) {
        // StorageLike has no removeItem: an empty value reads as "none".
        options.storage.setItem(TORRSERVER_ACTIVE_STORAGE_KEY, '');
      } else {
        options.storage.setItem(TORRSERVER_ACTIVE_STORAGE_KEY, sourceId);
      }
    } catch (error) {
      void error;
    }
  }

  return {
    store,
    service,
    refresh: () =>
      // Restart providers so the backend endpoint is re-fetched on every
      // manual refresh (DiscoveryService.start is idempotent only while
      // started; stop() resets the cycle and aborts in-flight fetches).
      service
        .stop()
        .then(() => service.start())
        .then(() => service.refresh()),
    addManual: (input: AddManualSourceInput) => store.addManual(input),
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
  };
}