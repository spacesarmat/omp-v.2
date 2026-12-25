import { describe, it, expect } from 'vitest';
import { createTorrServerHttpTransport } from './torrserverTransport';
import type { TransportRequest } from '@omp/torrserver';

interface FakeXhr {
  method: string;
  url: string;
  headers: Record<string, string>;
  timeout: number;
  status: number;
  responseText: string;
  responseHeaders: string;
  sent: boolean;
  aborted: boolean;
  onload: (() => void) | null;
  onerror: (() => void) | null;
  ontimeout: (() => void) | null;
  open(method: string, url: string): void;
  setRequestHeader(name: string, value: string): void;
  send(): void;
  abort(): void;
  getAllResponseHeaders(): string;
}

function makeFakeXhr(behavior: 'ok' | 'unauthorized' | 'timeout' | 'error') {
  const xhr: FakeXhr = {
    method: '',
    url: '',
    headers: {},
    timeout: 0,
    status: 0,
    responseText: '',
    responseHeaders: '',
    sent: false,
    aborted: false,
    onload: null,
    onerror: null,
    ontimeout: null,
    open(method, url) {
      this.method = method;
      this.url = url;
    },
    setRequestHeader(name, value) {
      this.headers[name] = value;
    },
    send() {
      this.sent = true;
      if (behavior === 'ok') {
        this.status = 200;
        this.responseText = 'MatriX.152';
        this.responseHeaders = 'content-type: text/plain\r\n';
      } else if (behavior === 'unauthorized') {
        this.status = 401;
        this.responseText = '';
      } else if (behavior === 'timeout') {
        this.ontimeout?.();
        return;
      } else {
        this.onerror?.();
        return;
      }
      this.onload?.();
    },
    abort() {
      this.aborted = true;
    },
    getAllResponseHeaders() {
      return this.responseHeaders;
    },
  };
  return xhr;
}

const req: TransportRequest = { method: 'GET', url: 'http://192.168.1.5:8090/echo' };

describe('createTorrServerHttpTransport', () => {
  it('passes through a 200 response with body and headers', async () => {
    const xhr = makeFakeXhr('ok');
    const transport = createTorrServerHttpTransport({ xhrFactory: () => xhr as unknown as XMLHttpRequest });

    const res = await transport.request(req);

    expect(xhr.method).toBe('GET');
    expect(xhr.url).toBe('http://192.168.1.5:8090/echo');
    expect(res.status).toBe(200);
    expect(res.body).toBe('MatriX.152');
    expect(res.headers['content-type']).toBe('text/plain');
  });

  it('passes through a 401 without treating it as failure', async () => {
    const xhr = makeFakeXhr('unauthorized');
    const transport = createTorrServerHttpTransport({ xhrFactory: () => xhr as unknown as XMLHttpRequest });

    const res = await transport.request(req);

    expect(res.status).toBe(401);
  });

  it('rejects on timeout and aborts nothing twice', async () => {
    const xhr = makeFakeXhr('timeout');
    const transport = createTorrServerHttpTransport({ timeoutMs: 3000, xhrFactory: () => xhr as unknown as XMLHttpRequest });

    await expect(transport.request(req)).rejects.toThrow();
    expect(xhr.timeout).toBe(3000);
  });

  it('rejects on network error', async () => {
    const xhr = makeFakeXhr('error');
    const transport = createTorrServerHttpTransport({ xhrFactory: () => xhr as unknown as XMLHttpRequest });

    await expect(transport.request(req)).rejects.toThrow();
  });

  it('never sets an Authorization header', async () => {
    const xhr = makeFakeXhr('ok');
    const transport = createTorrServerHttpTransport({ xhrFactory: () => xhr as unknown as XMLHttpRequest });

    await transport.request({ method: 'GET', url: 'http://192.168.1.5:8090/echo' });

    expect(Object.keys(xhr.headers).some((k) => k.toLowerCase() === 'authorization')).toBe(false);
  });

  it('defaults the timeout to 3000ms', async () => {
    const xhr = makeFakeXhr('ok');
    const transport = createTorrServerHttpTransport({ xhrFactory: () => xhr as unknown as XMLHttpRequest });

    await transport.request(req);

    expect(xhr.timeout).toBe(3000);
  });
});