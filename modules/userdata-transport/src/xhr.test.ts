/**
 * XHR adapter (design §7): Chromium 53 baseline — Promise-wrapped XHR,
 * lower-case response headers, explicit responseType, timeout only when > 0.
 * The fake XHR is hand-rolled: no DOM, no new test dependencies.
 */
import { describe, expect, it } from 'vitest';
import { createXhrPort } from './xhr.js';

class FakeXHR {
  status = 0;
  responseText = '';
  headersRaw = '';
  timeout = 0;
  responseType = '';
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onabort: (() => void) | null = null;
  method = '';
  url = '';
  sentBody: string | undefined;
  sentHeaders: Record<string, string> = {};

  open(method: string, url: string): void {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(name: string, value: string): void {
    this.sentHeaders[name] = value;
  }
  send(body?: string): void {
    this.sentBody = body;
  }
  getAllResponseHeaders(): string {
    return this.headersRaw;
  }
  respond(status: number, bodyText: string, headersRaw = ''): void {
    this.status = status;
    this.responseText = bodyText;
    this.headersRaw = headersRaw;
    this.onload?.();
  }
  fail(kind: 'error' | 'timeout' | 'abort'): void {
    const handler =
      kind === 'error' ? this.onerror : kind === 'timeout' ? this.ontimeout : this.onabort;
    handler?.();
  }
}

function harness() {
  const created: FakeXHR[] = [];
  const factory = (): XMLHttpRequest => {
    const xhr = new FakeXHR();
    created.push(xhr);
    return xhr as unknown as XMLHttpRequest;
  };
  return { created, factory };
}

describe('createXhrPort', () => {
  it('opens GET with path, text responseType, no Content-Type, no body', () => {
    const { created, factory } = harness();
    createXhrPort({ factory }).request({ method: 'GET', path: '/v1/sync/pull?cursor=0' });
    const xhr = created[0];
    expect(xhr?.method).toBe('GET');
    expect(xhr?.url).toBe('/v1/sync/pull?cursor=0');
    expect(xhr?.responseType).toBe('text');
    expect(xhr?.sentHeaders['Content-Type']).toBeUndefined();
    expect(xhr?.sentBody).toBeUndefined();
  });

  it('sends JSON body with Content-Type on POST', () => {
    const { created, factory } = harness();
    createXhrPort({ factory }).request({ method: 'POST', path: '/v1/sync/push', body: { a: 1 } });
    const xhr = created[0];
    expect(xhr?.sentBody).toBe('{"a":1}');
    expect(xhr?.sentHeaders['Content-Type']).toBe('application/json');
  });

  it('forwards custom headers', () => {
    const { created, factory } = harness();
    createXhrPort({ factory }).request({
      method: 'POST',
      path: '/v1/sync/push',
      body: {},
      headers: { Authorization: 'Bearer x' },
    });
    expect(created[0]?.sentHeaders.Authorization).toBe('Bearer x');
  });

  it('resolves status, bodyText and lower-case headers', async () => {
    const { created, factory } = harness();
    const pending = createXhrPort({ factory }).request({ method: 'GET', path: '/x' });
    created[0]?.respond(200, '{}', 'Content-Type: application/json\r\nRetry-After: 30\r\n');
    const res = await pending;
    expect(res).toEqual({
      status: 200,
      bodyText: '{}',
      headers: { 'content-type': 'application/json', 'retry-after': '30' },
    });
  });

  it('duplicate response headers: last wins', async () => {
    const { created, factory } = harness();
    const pending = createXhrPort({ factory }).request({ method: 'GET', path: '/x' });
    created[0]?.respond(200, '', 'X-A: 1\r\nx-a: 2\r\n');
    const res = await pending;
    expect(res.headers).toEqual({ 'x-a': '2' });
  });

  it('sets timeout only when timeoutMs > 0', () => {
    const h1 = harness();
    createXhrPort({ factory: h1.factory, timeoutMs: 5000 }).request({ method: 'GET', path: '/x' });
    expect(h1.created[0]?.timeout).toBe(5000);
    const h2 = harness();
    createXhrPort({ factory: h2.factory }).request({ method: 'GET', path: '/x' });
    expect(h2.created[0]?.timeout).toBe(0);
    const h3 = harness();
    createXhrPort({ factory: h3.factory, timeoutMs: 0 }).request({ method: 'GET', path: '/x' });
    expect(h3.created[0]?.timeout).toBe(0);
  });

  it('rejects on error/timeout/abort', async () => {
    const cases: Array<['error' | 'timeout' | 'abort', string]> = [
      ['error', 'xhr: network error'],
      ['timeout', 'xhr: timeout'],
      ['abort', 'xhr: aborted'],
    ];
    for (const [kind, message] of cases) {
      const { created, factory } = harness();
      const pending = createXhrPort({ factory }).request({ method: 'GET', path: '/x' });
      created[0]?.fail(kind);
      let caught: unknown;
      try {
        await pending;
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toBe(message);
    }
  });

  it('resolves non-2xx as-is (dumb port)', async () => {
    const { created, factory } = harness();
    const pending = createXhrPort({ factory }).request({
      method: 'POST',
      path: '/v1/sync/push',
      body: {},
    });
    created[0]?.respond(500, '{"error":"internal"}');
    const res = await pending;
    expect(res.status).toBe(500);
    expect(res.bodyText).toBe('{"error":"internal"}');
  });
});