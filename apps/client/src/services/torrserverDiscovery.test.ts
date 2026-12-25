import { describe, it, expect } from 'vitest';
import {
  createTorrServerDiscovery,
  TORRSERVER_ACTIVE_STORAGE_KEY,
} from './torrserverDiscovery';
import type { BackendServices } from './backend';
import type { InstancesFetcher } from '@omp/torrserver';
import type { TransportRequest, TransportResponse } from '@omp/torrserver';

function memoryStorage() {
  const map: Record<string, string> = {};
  return {
    getItem: (key: string) => (key in map ? (map[key] ?? null) : null),
    setItem: (key: string, value: string) => {
      map[key] = value;
    },
  };
}

function fakeServices(token: string | null): BackendServices {
  return {
    config: { get: () => ({ baseUrl: 'http://192.168.1.121:8080' }) },
    session: { get: () => (token === null ? null : { token, accountId: 'acc-1' }) },
  } as unknown as BackendServices;
}

function okTransport(): { request: (req: TransportRequest) => Promise<TransportResponse> } {
  return {
    request: () =>
      Promise.resolve({
        status: 200,
        headers: {},
        body: 'MatriX.152',
      }),
  };
}

function instancesFetcher(instances: unknown[]): InstancesFetcher {
  return () =>
    Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ instances }),
    });
}

describe('createTorrServerDiscovery', () => {
  it('refresh stores backend-discovered instances as mdns sources', async () => {
    const discovery = createTorrServerDiscovery({
      services: fakeServices('tok'),
      platform: 'tv',
      fetcher: instancesFetcher([
        { instanceName: 'TorrServer', host: '192.168.1.5', port: 8090, version: 'MatriX.152', status: 'ok' },
      ]),
      transport: okTransport(),
    });

    const sources = await discovery.refresh();

    expect(sources.length).toBeGreaterThanOrEqual(1);
    const mdns = sources.filter((s) => s.discovery === 'mdns');
    expect(mdns).toHaveLength(1);
    expect(mdns[0]?.baseUrl).toBe('http://192.168.1.5:8090');
    expect(mdns[0]?.version).toBe('MatriX.152');
  });

  it('refresh resolves with an empty list when the endpoint is 404 (bridge off)', async () => {
    const discovery = createTorrServerDiscovery({
      services: fakeServices('tok'),
      platform: 'tv',
      fetcher: () =>
        Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({ error: 'not_found' }) }),
      transport: okTransport(),
    });

    const sources = await discovery.refresh();

    expect(sources).toHaveLength(0);
  });

  it('refresh works without a token (provider no-op)', async () => {
    let fetched = 0;
    const discovery = createTorrServerDiscovery({
      services: fakeServices(null),
      platform: 'tv',
      fetcher: () => {
        fetched += 1;
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ instances: [] }) });
      },
      transport: okTransport(),
    });

    const sources = await discovery.refresh();

    expect(sources).toHaveLength(0);
    expect(fetched).toBe(0);
  });

  it('addManual appears in the list as a manual source', async () => {
    const discovery = createTorrServerDiscovery({
      services: fakeServices('tok'),
      platform: 'tv',
      fetcher: instancesFetcher([]),
      transport: okTransport(),
    });

    const added = await discovery.addManual({ baseUrl: 'http://192.168.1.9:8090' });
    const sources = await discovery.refresh();

    expect(added.discovery).toBe('manual');
    expect(sources.some((s) => s.sourceId === added.sourceId)).toBe(true);
  });

  it('select + getActive round-trip through storage; unknown id rejects', async () => {
    const storage = memoryStorage();
    const discovery = createTorrServerDiscovery({
      services: fakeServices('tok'),
      storage,
      platform: 'tv',
      fetcher: instancesFetcher([]),
      transport: okTransport(),
    });

    const added = await discovery.addManual({ baseUrl: 'http://192.168.1.9:8090' });
    await discovery.select(added.sourceId);

    const active = await discovery.getActive();
    expect(active).toBeDefined();
    expect(active?.sourceId).toBe(added.sourceId);
    expect(storage.getItem(TORRSERVER_ACTIVE_STORAGE_KEY)).toBe(added.sourceId);

    await expect(discovery.select('no-such-id')).rejects.toThrow();
  });

  it('getActive returns undefined for a stale active id', async () => {
    const storage = memoryStorage();
    storage.setItem(TORRSERVER_ACTIVE_STORAGE_KEY, 'gone');
    const discovery = createTorrServerDiscovery({
      services: fakeServices('tok'),
      storage,
      platform: 'tv',
      fetcher: instancesFetcher([]),
      transport: okTransport(),
    });

    expect(await discovery.getActive()).toBeUndefined();
  });

  it('double refresh re-fetches the endpoint (review MINOR-2 cycle)', async () => {
    let calls = 0;
    const discovery = createTorrServerDiscovery({
      services: fakeServices('tok'),
      platform: 'tv',
      fetcher: () => {
        calls += 1;
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              instances: [
                { instanceName: 'TorrServer', host: '192.168.1.5', port: 8090, version: 'MatriX.152', status: 'ok' },
              ],
            }),
        });
      },
      transport: okTransport(),
    });

    await discovery.refresh();
    await discovery.refresh();

    expect(calls).toBe(2);
  });

  it('remove clears the active selection when it points at the removed source', async () => {
    const storage = memoryStorage();
    const discovery = createTorrServerDiscovery({
      services: fakeServices('tok'),
      storage,
      platform: 'tv',
      fetcher: instancesFetcher([]),
      transport: okTransport(),
    });

    const added = await discovery.addManual({ baseUrl: 'http://192.168.1.9:8090' });
    await discovery.select(added.sourceId);
    await discovery.remove(added.sourceId);

    expect(await discovery.getActive()).toBeUndefined();
    expect(storage.getItem(TORRSERVER_ACTIVE_STORAGE_KEY)).toBe('');
  });
});