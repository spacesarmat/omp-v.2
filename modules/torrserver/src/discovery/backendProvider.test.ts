import { describe, it, expect } from 'vitest';
import {
  BackendInstancesProvider,
  type InstancesFetcher,
} from './backendProvider.js';
import type { DiscoveredInstance } from './candidates.js';

interface FetchCall {
  url: string;
  auth?: string;
  signal?: AbortSignal;
}

function makeFetcher(
  responses: Array<
    | { status: number; body?: unknown }
    | { error: Error }
  >,
) {
  const calls: FetchCall[] = [];
  let i = 0;
  const fetcher: InstancesFetcher = (url, init) => {
    calls.push({
      url,
      auth: (init?.headers as Record<string, string> | undefined)?.Authorization,
      signal: init?.signal,
    });
    const r = responses[Math.min(i++, responses.length - 1)];
    if ('error' in r) return Promise.reject(r.error);
    return Promise.resolve({
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      json: () => Promise.resolve(r.body),
    });
  };
  return { fetcher, calls };
}

function collect(provider: BackendInstancesProvider): Promise<DiscoveredInstance[]> {
  const found: DiscoveredInstance[] = [];
  return provider.start((c) => found.push(c)).then(() => found);
}

describe('BackendInstancesProvider', () => {
  it('maps endpoint instances to mdns DiscoveredInstances with bearer auth', async () => {
    const { fetcher, calls } = makeFetcher([
      {
        status: 200,
        body: {
          instances: [
            {
              instanceName: 'TorrServer',
              host: '192.168.1.121',
              port: 8090,
              version: 'MatriX.152',
              path: '/',
              status: 'ok',
            },
            {
              instanceName: 'TLS',
              host: '192.168.1.50',
              port: 8090,
              httpsPort: '8443',
              status: 'ok',
            },
          ],
        },
      },
    ]);
    const provider = new BackendInstancesProvider({
      baseUrl: 'http://192.168.1.121:8080/',
      token: () => 'tok123',
      fetcher,
    });

    const found = await collect(provider);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('http://192.168.1.121:8080/v1/torrserver/instances');
    expect(calls[0]?.auth).toBe('Bearer tok123');
    expect(found).toHaveLength(2);
    expect(found[0]).toEqual({
      instanceName: 'TorrServer',
      host: '192.168.1.121',
      port: 8090,
      https: false,
      txt: { version: 'MatriX.152', path: '/' },
      source: 'mdns',
    });
    expect(found[1]?.https).toBe(true);
    expect(found[1]?.txt).toEqual({ httpsPort: '8443' });
  });

  it('does not fetch without a token', async () => {
    const { fetcher, calls } = makeFetcher([{ status: 200, body: { instances: [] } }]);
    const provider = new BackendInstancesProvider({
      baseUrl: 'http://backend:8080',
      token: () => null,
      fetcher,
    });

    const found = await collect(provider);

    expect(calls).toHaveLength(0);
    expect(found).toHaveLength(0);
  });

  it('resolves silently on fetch errors and non-200 responses', async () => {
    for (const response of [
      { error: new Error('network down') },
      { status: 404, body: { error: 'not_found' } },
      { status: 500, body: { error: 'internal' } },
    ] satisfies Array<{ status: number; body?: unknown } | { error: Error }>) {
      const { fetcher } = makeFetcher([response]);
      const provider = new BackendInstancesProvider({
        baseUrl: 'http://backend:8080',
        token: () => 'tok',
        fetcher,
      });
      const found = await collect(provider);
      expect(found).toHaveLength(0);
    }
  });

  it('skips malformed entries', async () => {
    const { fetcher } = makeFetcher([
      {
        status: 200,
        body: {
          instances: [
            { host: '', port: 8090 },
            { host: '192.168.1.5', port: 0 },
            { host: '192.168.1.6', port: '8090' },
            { host: '192.168.1.7', port: 8090 },
          ],
        },
      },
    ]);
    const provider = new BackendInstancesProvider({
      baseUrl: 'http://backend:8080',
      token: () => 'tok',
      fetcher,
    });

    const found = await collect(provider);

    expect(found).toHaveLength(1);
    expect(found[0]?.host).toBe('192.168.1.7');
  });

  it('stop() marks the in-flight fetch signal aborted', async () => {
    // Chromium 53 baseline (ADR-033 slice task 5): the provider uses a
    // flag-based abort handle (the platform abort-controller global is
    // Chrome 66+), so stop() flips signal.aborted; fetchers observe the
    // flag instead of receiving an abort event.
    let captured: { aborted: boolean } | undefined;
    const fetcher: InstancesFetcher = (_url, init) => {
      captured = init?.signal as unknown as { aborted: boolean };
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ instances: [] }),
      });
    };
    const provider = new BackendInstancesProvider({
      baseUrl: 'http://backend:8080',
      token: () => 'tok',
      fetcher,
    });

    await provider.start(() => {});
    await provider.stop();

    expect(captured?.aborted).toBe(true);
  });

  it('default fetcher never forwards the abort handle to native fetch', async () => {
    // Review MAJOR-1: modern engines WebIDL-validate RequestInit.signal and
    // throw TypeError for a non-AbortSignal value; the default fetcher must
    // pass headers only (the flag-based handle stays internal).
    const calls: Array<{ url: string; init?: { signal?: unknown } }> = [];
    const original = globalThis.fetch;
    globalThis.fetch = ((url: string, init?: { signal?: unknown }) => {
      calls.push({ url, init });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ instances: [] }),
      });
    }) as typeof globalThis.fetch;
    try {
      const provider = new BackendInstancesProvider({
        baseUrl: 'http://backend:8080',
        token: () => 'tok',
      });
      await provider.start(() => {});
    } finally {
      globalThis.fetch = original;
    }

    expect(calls).toHaveLength(1);
    expect(calls[0]?.init?.signal).toBeUndefined();
    expect(calls[0]?.url).toBe('http://backend:8080/v1/torrserver/instances');
  });

  it('deadlines the endpoint fetch (Greptile PR #79)', async () => {
    // A stalled backend response must not block refresh() forever: the
    // fetch race times out, start() resolves silently with no candidates.
    const fetcher: InstancesFetcher = () => new Promise(() => {});
    const provider = new BackendInstancesProvider({
      baseUrl: 'http://backend:8080',
      token: () => 'tok',
      fetcher,
      timeoutMs: 20,
    });

    const found = await collect(provider);

    expect(found).toHaveLength(0);
  });

  it('deadlines the response-body wait (Greptile PR #79)', async () => {
    // The fetch resolves but the body never arrives: the json() race times
    // out, start() resolves silently.
    const fetcher: InstancesFetcher = () =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => new Promise(() => {}),
      });
    const provider = new BackendInstancesProvider({
      baseUrl: 'http://backend:8080',
      token: () => 'tok',
      fetcher,
      timeoutMs: 20,
    });

    const found = await collect(provider);

    expect(found).toHaveLength(0);
  });

  it('getter form resolves the origin at request time (Greptile PR #85 F12)', async () => {
    // The mobile backend URL is user-editable after construction: a snapshot
    // string would keep probing the old origin, so the getter is re-read per
    // start().
    const { fetcher, calls } = makeFetcher([
      { status: 200, body: { instances: [] } },
      { status: 200, body: { instances: [] } },
    ]);
    let current = 'http://old.backend:8080';
    const provider = new BackendInstancesProvider({
      baseUrl: () => current,
      token: () => 'tok',
      fetcher,
    });

    await collect(provider);
    current = 'http://new.backend:8080';
    await collect(provider);

    expect(calls.map((c) => c.url)).toEqual([
      'http://old.backend:8080/v1/torrserver/instances',
      'http://new.backend:8080/v1/torrserver/instances',
    ]);
  });

  it('getter returning a non-string degrades silently (empty origin)', async () => {
    // null/undefined/non-string resolve to '' -> the fetch fails -> the
    // provider catches and degrades (module contract: discovery is best-effort).
    const fetcher: InstancesFetcher = () => Promise.reject(new Error('invalid url'));
    const provider = new BackendInstancesProvider({
      baseUrl: () => null,
      token: () => 'tok',
      fetcher,
    });

    const found = await collect(provider);

    expect(found).toHaveLength(0);
  });
});