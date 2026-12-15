import { describe, expect, it } from 'vitest';
import { RETRY_WITHOUT_CREDENTIALS } from './auth.js';
import {
  InsecureTransportError,
  SelfSignedUntrustedError,
  TorrServerUrlError,
  TooManyRedirectsError,
} from './errors.js';
import {
  MemoryFingerprintTrustStore,
  SecureTransport,
} from './transport.js';
import type { HttpTransport, TransportRequest, TransportResponse } from './transport.js';

const credentials = { user: 'admin', password: 's3cret' };
const basicHeader = `Basic ${btoa('admin:s3cret')}`;

function response(status: number, headers: Record<string, string> = {}, body = ''): TransportResponse {
  return { status, headers, body };
}

class FakeTransport implements HttpTransport {
  readonly calls: TransportRequest[] = [];

  constructor(private readonly responses: TransportResponse[] = []) {}

  async request(req: TransportRequest): Promise<TransportResponse> {
    this.calls.push(req);
    return this.responses.shift() ?? response(200, {}, 'ok');
  }
}

function redirect(location: string): TransportResponse {
  return response(302, { location });
}

describe('SecureTransport — credentials policy before dispatch', () => {
  it('sends the Basic header on the initial request (loopback)', async () => {
    const transport = new FakeTransport();
    const secure = new SecureTransport({ transport, credentials });
    await secure.request({ method: 'POST', url: 'http://127.0.0.1:8090/echo', body: '{}' });
    expect(transport.calls).toHaveLength(1);
    expect(transport.calls[0]?.headers?.['Authorization']).toBe(basicHeader);
  });

  it('blocks credentials over HTTP on a LAN host before any request', async () => {
    const transport = new FakeTransport();
    const secure = new SecureTransport({ transport, credentials });
    await expect(
      secure.request({ method: 'POST', url: 'http://192.168.1.5:8090/echo', body: '{}' }),
    ).rejects.toThrow(InsecureTransportError);
    expect(transport.calls).toHaveLength(0);
  });

  it('rejects a negotiated TLS 1.1 connection before any request', async () => {
    const transport = new FakeTransport();
    const secure = new SecureTransport({ transport, credentials });
    await expect(
      secure.request({
        method: 'GET',
        url: 'https://host:8090/echo',
        tls: { version: 'TLS 1.1' },
      }),
    ).rejects.toThrow(InsecureTransportError);
    expect(transport.calls).toHaveLength(0);
  });

  it('requires a confirmed fingerprint for self-signed TLS with credentials', async () => {
    const transport = new FakeTransport();
    const trust = new MemoryFingerprintTrustStore();
    const secure = new SecureTransport({ transport, credentials, trust });
    const req = {
      method: 'GET' as const,
      url: 'https://host:8090/echo',
      tls: { version: 'TLS 1.2', selfSigned: true, fingerprint: 'AA:BB' },
    };
    await expect(secure.request(req)).rejects.toThrow(SelfSignedUntrustedError);
    expect(transport.calls).toHaveLength(0);
    trust.trust('host', 'AA:BB');
    await secure.request(req);
    expect(transport.calls).toHaveLength(1);
  });

  it('does not retry without credentials on failure', async () => {
    expect(RETRY_WITHOUT_CREDENTIALS).toBe(false);
  });
});

describe('SecureTransport — redirect policy', () => {
  it('follows up to 3 redirects and strips Authorization on every hop', async () => {
    const transport = new FakeTransport([
      redirect('/b'),
      redirect('/c'),
      redirect('/d'),
      response(200, {}, 'done'),
    ]);
    const secure = new SecureTransport({ transport, credentials });
    const res = await secure.request({ method: 'GET', url: 'http://127.0.0.1:8090/a' });
    expect(res.body).toBe('done');
    expect(transport.calls).toHaveLength(4);
    expect(transport.calls[0]?.headers?.['Authorization']).toBe(basicHeader);
    for (const call of transport.calls.slice(1)) {
      expect(call.headers?.['Authorization']).toBeUndefined();
    }
  });

  it('strips a differently cased Authorization on redirect (case-insensitive)', async () => {
    // CodeRabbit Major, PR #41 round 13: the raw header record preserves the
    // caller-provided casing - an exact-match delete must not let an
    // 'AUTHORIZATION'/'authorization' variant leak to the redirect target.
    const transport = new FakeTransport([redirect('/b'), response(200, {}, 'done')]);
    const secure = new SecureTransport({ transport, credentials });
    await secure.request({
      method: 'GET',
      url: 'http://127.0.0.1:8090/a',
      headers: { AUTHORIZATION: 'Basic caller', authorization: 'Basic caller2' },
    });
    expect(transport.calls).toHaveLength(2);
    // No duplicate policy header on the initial call: the caller's own auth
    // header (any casing) wins, and NOTHING auth-related survives the hop.
    expect(transport.calls[0]?.headers?.['Authorization']).toBeUndefined();
    for (const call of transport.calls.slice(1)) {
      for (const key of Object.keys(call.headers ?? {})) {
        expect(key.toLowerCase()).not.toBe('authorization');
      }
    }
  });

  it('fails when the chain exceeds 3 redirects', async () => {
    const transport = new FakeTransport([redirect('/1'), redirect('/2'), redirect('/3'), redirect('/4')]);
    const secure = new SecureTransport({ transport, credentials });
    await expect(secure.request({ method: 'GET', url: 'http://127.0.0.1:8090/0' })).rejects.toThrow(
      TooManyRedirectsError,
    );
    expect(transport.calls).toHaveLength(4);
  });

  it('blocks an HTTPS-to-HTTP downgrade redirect to a non-loopback host', async () => {
    const transport = new FakeTransport([redirect('http://192.168.1.5:8090/x')]);
    const secure = new SecureTransport({ transport, credentials });
    await expect(
      secure.request({ method: 'GET', url: 'https://host:8090/a', tls: { version: 'TLS 1.2' } }),
    ).rejects.toThrow(InsecureTransportError);
    expect(transport.calls).toHaveLength(1);
  });

  it('allows an HTTPS-to-HTTP redirect to loopback', async () => {
    const transport = new FakeTransport([redirect('http://127.0.0.1:8090/x'), response(200, {}, 'ok')]);
    const secure = new SecureTransport({ transport, credentials });
    const res = await secure.request({
      method: 'GET',
      url: 'https://host:8090/a',
      tls: { version: 'TLS 1.2' },
    });
    expect(res.status).toBe(200);
    expect(transport.calls).toHaveLength(2);
    expect(transport.calls[1]?.url).toBe('http://127.0.0.1:8090/x');
  });

  it('re-applies the credentials policy on the redirect target', async () => {
    const transport = new FakeTransport([redirect('http://192.168.1.5:8090/x')]);
    const secure = new SecureTransport({ transport, credentials });
    await expect(
      secure.request({ method: 'GET', url: 'https://host:8090/a', tls: { version: 'TLS 1.2' } }),
    ).rejects.toThrow(InsecureTransportError);
    expect(transport.calls).toHaveLength(1);
  });

  it('rejects dangerous redirect targets', async () => {
    for (const location of ['javascript:alert(1)', 'file:///etc/passwd']) {
      const transport = new FakeTransport([redirect(location)]);
      const secure = new SecureTransport({ transport, credentials });
      await expect(
        secure.request({ method: 'GET', url: 'http://127.0.0.1:8090/a' }),
      ).rejects.toThrow(TorrServerUrlError);
    }
  });

  it('passes through a 3xx without Location', async () => {
    const transport = new FakeTransport([response(304)]);
    const secure = new SecureTransport({ transport, credentials });
    const res = await secure.request({ method: 'GET', url: 'http://127.0.0.1:8090/a' });
    expect(res.status).toBe(304);
    expect(transport.calls).toHaveLength(1);
  });

  it('validates the initial URL scheme', async () => {
    const transport = new FakeTransport();
    const secure = new SecureTransport({ transport, credentials });
    await expect(
      secure.request({ method: 'GET', url: 'file:///etc/passwd' }),
    ).rejects.toThrow(TorrServerUrlError);
    expect(transport.calls).toHaveLength(0);
  });
});