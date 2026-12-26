import { describe, expect, it } from 'vitest';
import type {
  HttpTransport,
  InstancesFetcher,
  SecretStore,
  TransportRequest,
} from '@omp/torrserver';

import type { BackendAuth, StorageLike } from './backendAuth';
import {
  TORRSERVER_ACTIVE_STORAGE_KEY,
  TORRSERVER_SOURCES_STORAGE_KEY,
  createMobileTorrServerDiscovery,
  createWiredMobileDiscovery,
} from './torrserverDiscovery';

// In-memory fakes (same pattern as backendAuth.test.ts): tests assert real
// persisted state in the fakes (store contents, storage dump), never mocks of
// the unit under test. Fake BackendAuth/InstancesFetcher/HttpTransport are
// collaborator seams only.

function createMemoryStorage(): StorageLike & { dump(): Map<string, string> } {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    dump: () => map,
  };
}

interface FakeAuthOptions {
  baseUrl: string | null;
  token: string | null;
}

function createFakeAuth(options: FakeAuthOptions): BackendAuth {
  return {
    getBaseUrl: () => options.baseUrl,
    setBaseUrl: () => Promise.resolve(),
    requestEmailCode: () => Promise.resolve(),
    verifyEmailCode: () => Promise.resolve({ token: options.token ?? 'unused' }),
    init: () => Promise.resolve(),
    getSession: () => (options.token === null ? null : { token: options.token }),
    logout: () => Promise.resolve(),
  };
}

interface FetcherSpy {
  fetcher: InstancesFetcher;
  calls: Array<{ url: string; headers?: Record<string, string> }>;
}

function createInstancesFetcher(
  response: { instances?: unknown[] } | null,
): FetcherSpy {
  const calls: FetcherSpy['calls'] = [];
  const fetcher: InstancesFetcher = (url, init) => {
    calls.push({ url, headers: init?.headers });
    if (response === null) {
      return Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({}) });
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(response),
    });
  };
  return { fetcher, calls };
}

type RouteResult = { status: number; body: string } | 'throw';

function createFakeTransport(
  route: (req: TransportRequest) => RouteResult,
): HttpTransport & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    request: (req: TransportRequest) => {
      calls.push(req.url);
      const result = route(req);
      if (result === 'throw') {
        return Promise.reject(new Error('fake transport: unreachable'));
      }
      return Promise.resolve({
        status: result.status,
        headers: {},
        body: result.body,
      });
    },
  };
}

describe('createMobileTorrServerDiscovery', () => {
  it('refresh merges backend-provider sources with manual sources', async () => {
    const storage = createMemoryStorage();
    const auth = createFakeAuth({
      baseUrl: 'https://backend.example.com',
      token: 'tok-1',
    });
    const fetcher = createInstancesFetcher({
      instances: [
        { instanceName: 'Living room', host: '192.168.1.20', port: 8090, version: '5.20' },
      ],
    });
    const transport = createFakeTransport((req) =>
      req.url.includes('192.168.1.20:8090') ? { status: 200, body: '5.20' } : 'throw',
    );
    const discovery = createMobileTorrServerDiscovery({
      auth,
      storage,
      fetcher: fetcher.fetcher,
      transport,
    });

    const first = await discovery.refresh();
    const discovered = first.find((source) => source.baseUrl === 'http://192.168.1.20:8090');
    expect(discovered).toBeDefined();
    expect(discovered?.discovery).toBe('mdns');
    expect(discovered?.version).toBe('5.20');

    const manual = await discovery.addManual({
      baseUrl: 'http://192.168.1.30:8090',
      instanceName: 'Office',
    });
    expect(manual.discovery).toBe('manual');
    expect(manual.kind).toBe('lan');

    const second = await discovery.refresh();
    const manualAgain = second.find((source) => source.sourceId === manual.sourceId);
    expect(manualAgain).toBeDefined();
    expect(manualAgain?.discovery).toBe('manual');
    const discoveredAgain = second.find(
      (source) => source.sourceId === discovered?.sourceId,
    );
    expect(discoveredAgain).toBeDefined();
    expect(discoveredAgain?.discovery).toBe('mdns');

    // Real persisted state: both records live in StorageLike.
    const stored = JSON.parse(
      storage.dump().get(TORRSERVER_SOURCES_STORAGE_KEY) ?? '[]',
    ) as Array<{ sourceId: string }>;
    expect(stored.length).toBe(2);
  });

  it('sees sources written directly to storage by other writers (F4: no memory cache)', async () => {
    const storage = createMemoryStorage();
    const auth = createFakeAuth({ baseUrl: null, token: null });
    const transport = createFakeTransport(() => 'throw');
    const discovery = createMobileTorrServerDiscovery({
      auth,
      storage,
      transport,
    });

    // First read primes any persistence state.
    await discovery.refresh();

    // torrserverCredentials.ts and the trust flow write this same key
    // directly; the discovery layer must not mask those writes behind a
    // stale in-memory array (Greptile PR #85 F4: reads always hit storage).
    storage.setItem(
      TORRSERVER_SOURCES_STORAGE_KEY,
      JSON.stringify([
        {
          sourceId: 'manual-external',
          kind: 'lan',
          instanceName: 'External',
          baseUrl: 'http://192.168.1.40:8090',
          discovery: 'manual',
          lastSeenAt: 1,
        },
      ]),
    );

    const sources = await discovery.refresh();
    expect(sources.map((s) => s.sourceId)).toContain('manual-external');
  });

  it('without a token the backend provider is skipped and refresh does not throw', async () => {
    const storage = createMemoryStorage();
    const auth = createFakeAuth({
      baseUrl: 'https://backend.example.com',
      token: null,
    });
    const fetcher = createInstancesFetcher({ instances: [] });
    const transport = createFakeTransport(() => 'throw');
    const discovery = createMobileTorrServerDiscovery({
      auth,
      storage,
      fetcher: fetcher.fetcher,
      transport,
    });

    const sources = await discovery.refresh();
    expect(sources).toEqual([]);
    expect(fetcher.calls.length).toBe(0);
    expect(await discovery.store.list()).toEqual([]);
  });

  it('select persists the active source id and remove clears it', async () => {
    const storage = createMemoryStorage();
    const auth = createFakeAuth({ baseUrl: null, token: null });
    const transport = createFakeTransport(() => 'throw');
    const discovery = createMobileTorrServerDiscovery({
      auth,
      storage,
      transport,
    });

    const a = await discovery.addManual({ baseUrl: 'http://192.168.1.40:8090' });
    const b = await discovery.addManual({ baseUrl: 'http://192.168.1.41:8090' });

    await discovery.select(a.sourceId);
    expect(storage.dump().get(TORRSERVER_ACTIVE_STORAGE_KEY)).toBe(a.sourceId);
    expect((await discovery.getActive())?.sourceId).toBe(a.sourceId);

    await expect(discovery.select('no-such-source')).rejects.toThrow(/unknown source/);

    await discovery.remove(a.sourceId);
    expect(await discovery.getActive()).toBeUndefined();
    expect(storage.dump().get(TORRSERVER_ACTIVE_STORAGE_KEY)).toBe('');

    await discovery.select(b.sourceId);
    expect(storage.dump().get(TORRSERVER_ACTIVE_STORAGE_KEY)).toBe(b.sourceId);

    // A new wiring over the same storage re-seeds the selection from storage.
    const reopened = createMobileTorrServerDiscovery({
      auth: createFakeAuth({ baseUrl: null, token: null }),
      storage,
      transport,
    });
    expect((await reopened.getActive())?.sourceId).toBe(b.sourceId);
  });

  it('probeAll returns per-source statuses via /echo mocks', async () => {
    const storage = createMemoryStorage();
    const auth = createFakeAuth({ baseUrl: null, token: null });
    const transport = createFakeTransport((req) => {
      if (req.url.includes('10.0.0.5:8090')) return { status: 200, body: '5.20' };
      if (req.url.includes('10.0.0.6:8090')) return { status: 401, body: '' };
      return 'throw';
    });
    const discovery = createMobileTorrServerDiscovery({
      auth,
      storage,
      transport,
    });

    const ok = await discovery.addManual({ baseUrl: 'http://10.0.0.5:8090' });
    const authRequired = await discovery.addManual({ baseUrl: 'http://10.0.0.6:8090' });
    const unreachable = await discovery.addManual({ baseUrl: 'http://10.0.0.7:8090' });

    const statuses = await discovery.probeAll();
    expect(statuses).toEqual({
      [ok.sourceId]: 'ok',
      [authRequired.sourceId]: 'auth_required',
      [unreachable.sourceId]: 'unreachable',
    });
    // Probes target /echo and carry no credentials.
    expect(transport.calls.length).toBe(3);
    expect(transport.calls.every((url) => url.endsWith('/echo'))).toBe(true);
  });

  it('injects the SecretStore for source credentials (task 8 seam)', async () => {
    const storage = createMemoryStorage();
    const auth = createFakeAuth({ baseUrl: null, token: null });
    const transport = createFakeTransport(() => 'throw');
    const puts: Array<{ ref: string; secret: string }> = [];
    const secrets: SecretStore = {
      put: (ref, secret) => {
        puts.push({ ref, secret });
        return Promise.resolve();
      },
      get: () => Promise.resolve(undefined),
      delete: () => Promise.resolve(),
    };
    const discovery = createMobileTorrServerDiscovery({
      auth,
      storage,
      transport,
      secrets,
    });

    const source = await discovery.addManual({
      baseUrl: 'https://10.0.0.9:8090',
      basicUser: 'user',
      password: 'pw-1',
    });

    // Real behavior: the injected store receives the credential under the
    // record's secretRef, and the secret never lands in StorageLike.
    expect(source.secretRef).toBeDefined();
    expect(puts).toEqual([{ ref: source.secretRef, secret: 'pw-1' }]);
    const stored = storage.dump().get(TORRSERVER_SOURCES_STORAGE_KEY) ?? '';
    expect(stored).not.toContain('pw-1');
  });

  it('createWiredMobileDiscovery passes injected secrets through (task 13 seam)', async () => {
    const storage = createMemoryStorage();
    const auth = createFakeAuth({ baseUrl: null, token: null });
    const transport = createFakeTransport(() => 'throw');
    const puts: Array<{ ref: string; secret: string }> = [];
    const secrets: SecretStore = {
      put: (ref, secret) => {
        puts.push({ ref, secret });
        return Promise.resolve();
      },
      get: () => Promise.resolve(undefined),
      delete: () => Promise.resolve(),
    };
    // With secrets injected the helper never reaches for the platform secure
    // store (the dynamic react-native-keychain import stays unexecuted in the
    // node test env), so it is behaviour-identical to the factory.
    const discovery = await createWiredMobileDiscovery({
      auth,
      storage,
      transport,
      secrets,
    });

    const source = await discovery.addManual({
      baseUrl: 'https://10.0.0.9:8090',
      basicUser: 'user',
      password: 'pw-wired',
    });

    expect(puts).toEqual([{ ref: source.secretRef, secret: 'pw-wired' }]);
    expect(
      storage.dump().get(TORRSERVER_SOURCES_STORAGE_KEY) ?? '',
    ).not.toContain('pw-wired');
  });
});