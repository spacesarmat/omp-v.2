import { describe, expect, it } from 'vitest';
import { createFetchPort } from './fetchPort';

interface FetchCall {
  url: string;
  init?: RequestInit;
}

function fakeFetch(status: number, body: string, headers: Record<string, string> = {}) {
  const calls: FetchCall[] = [];
  const fetchFn = async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return {
      status,
      headers: new Headers(headers),
      text: async () => body,
    } as Response;
  };
  return { fetchFn: fetchFn as unknown as typeof fetch, calls };
}

describe('createFetchPort', () => {
  it('prefixes the current backend base URL and returns lower-case headers', async () => {
    const fake = fakeFetch(200, '{"ok":true}', { 'Content-Type': 'application/json' });
    const port = createFetchPort({
      fetchFn: fake.fetchFn,
      getBaseUrl: () => 'https://backend.example.com',
    });

    const res = await port.request({
      method: 'POST',
      path: '/v1/sync/push',
      body: { ops: [] },
      headers: { 'Content-Type': 'application/json' },
    });

    expect(fake.calls[0]?.url).toBe('https://backend.example.com/v1/sync/push');
    expect(fake.calls[0]?.init?.method).toBe('POST');
    expect(fake.calls[0]?.init?.body).toBe(JSON.stringify({ ops: [] }));
    expect(res).toEqual({
      status: 200,
      bodyText: '{"ok":true}',
      headers: { 'content-type': 'application/json' },
    });
  });

  it('resolves non-2xx responses as-is and omits the body for GET', async () => {
    const fake = fakeFetch(409, '{"error":"device_account_conflict"}');
    const port = createFetchPort({ fetchFn: fake.fetchFn });

    const res = await port.request({ method: 'GET', path: '/v1/sync/pull?cursor=0' });
    expect(res.status).toBe(409);
    expect(fake.calls[0]?.url).toBe('/v1/sync/pull?cursor=0');
    expect(fake.calls[0]?.init?.body).toBeUndefined();
  });

  it('rejects when no backend base URL is configured', async () => {
    const fake = fakeFetch(200, '{}');
    const port = createFetchPort({
      fetchFn: fake.fetchFn,
      getBaseUrl: () => null,
    });
    await expect(
      port.request({ method: 'GET', path: '/v1/sync/pull' }),
    ).rejects.toThrow(/no backend base URL/);
    expect(fake.calls).toHaveLength(0);
  });

  // CodeRabbit PR #106: a request whose token was resolved before a backend
  // URL change must not carry the old token and outbox data to the new URL.
  it('sends a request when the bearer token still matches the current session', async () => {
    const fake = fakeFetch(200, '{"ok":true}');
    const port = createFetchPort({
      fetchFn: fake.fetchFn,
      getBaseUrl: () => 'https://backend.example.com',
      getToken: () => 'tok-current',
    });

    await port.request({
      method: 'POST',
      path: '/v1/sync/push',
      headers: { Authorization: 'Bearer tok-current' },
      body: { ops: [{ opId: 'op-1' }] },
    });
    expect(fake.calls).toHaveLength(1);
  });

  it('rejects an old bearer token and outbox payload after a backend URL change', async () => {
    const fake = fakeFetch(200, '{"ok":true}');
    let baseUrl = 'https://old.example.com';
    let token: string | null = 'tok-old';
    const port = createFetchPort({
      fetchFn: fake.fetchFn,
      getBaseUrl: () => baseUrl,
      getToken: () => token,
    });

    // The transport resolved tok-old just before setBaseUrl cleared the
    // session and switched the base URL.
    baseUrl = 'https://new.example.com';
    token = null;
    await expect(
      port.request({
        method: 'POST',
        path: '/v1/sync/push',
        headers: { Authorization: 'Bearer tok-old' },
        body: { ops: [{ opId: 'op-1' }] },
      }),
    ).rejects.toThrow(/session token changed/);
    expect(fake.calls).toHaveLength(0);

    // A newer session token at the new URL is also not the old request's.
    token = 'tok-new';
    await expect(
      port.request({
        method: 'POST',
        path: '/v1/sync/push',
        headers: { Authorization: 'Bearer tok-old' },
        body: { ops: [{ opId: 'op-1' }] },
      }),
    ).rejects.toThrow(/session token changed/);
    expect(fake.calls).toHaveLength(0);
  });
});
