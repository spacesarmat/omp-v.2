// TLS fingerprint tests (plan task 10). The OkHttp TurboModule (OmpTls) does
// not exist in the plain-Node vitest environment, so 'react-native' is mocked
// with a fake that mirrors exactly the surfaces the wrapper uses:
// TurboModuleRegistry.getEnforcing returns the fake OmpTls native module. The
// fake records calls and lets tests set the next probe/request outcome, so
// assertions cover real wrapper behavior (plaintext -> null, error -> null,
// fingerprint passthrough, trust gate fail-closed WITHOUT dispatch, trusted
// retry WITH Authorization + pin, response TlsInfo mapping) - no mocks of the
// unit under test (same pattern as secureStore.test.ts / nsd.test.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  InsecureTransportError,
  SelfSignedUntrustedError,
  TorrServerNetworkError,
  TorrServerUrlError,
  type FingerprintTrustStore,
  type SecretStore,
} from '@omp/torrserver';

interface PeerInfo {
  version: string;
  selfSigned: boolean;
  fingerprint: string;
}

const fake = vi.hoisted(() => {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const state = {
    probe: null as PeerInfo | Error | null,
    request:
      null as
        | {
            status: number;
            headers: Array<{ name: string; value: string }>;
            body: string;
            /** Absent for plain-HTTP dispatches (no handshake). */
            tls?: PeerInfo;
          }
        | Error
        | null,
  };
  return { calls, state };
});

vi.mock('react-native', () => {
  const { calls, state } = fake;
  return {
    TurboModuleRegistry: {
      getEnforcing: () => ({
        getPeerFingerprint: (...args: unknown[]) => {
          calls.push({ method: 'getPeerFingerprint', args });
          const outcome = state.probe;
          if (outcome === null) return Promise.resolve({ version: 'TLS 1.3', selfSigned: false, fingerprint: 'aa' });
          if (outcome instanceof Error) return Promise.reject(outcome);
          return Promise.resolve(outcome);
        },
        request: (options: Record<string, unknown>) => {
          calls.push({ method: 'request', args: [options] });
          const outcome = state.request;
          if (outcome === null) {
            return Promise.resolve({
              status: 200,
              headers: [{ name: 'Content-Type', value: 'text/plain' }],
              body: 'ok',
              tls: { version: 'TLS 1.3', selfSigned: false, fingerprint: 'aa' },
            });
          }
          if (outcome instanceof Error) return Promise.reject(outcome);
          return Promise.resolve(outcome);
        },
      }),
    },
  };
});

import { createMobileHttpTransport, getPeerFingerprint } from './tlsFingerprint';

function memorySecretStore(): SecretStore {
  const map = new Map<string, string>();
  return {
    put: (ref, secret) => {
      map.set(ref, secret);
      return Promise.resolve();
    },
    get: (ref) => Promise.resolve(map.get(ref)),
    delete: (ref) => {
      map.delete(ref);
      return Promise.resolve();
    },
  };
}

function trustStore(initial: Array<[string, string]> = []): FingerprintTrustStore & {
  isTrustedCalls: Array<[string, string]>;
} {
  const set = new Set(initial.map(([host, fp]) => `${host.toLowerCase()}\u0000${fp}`));
  const isTrustedCalls: Array<[string, string]> = [];
  return {
    isTrustedCalls,
    isTrusted: (hostname, fingerprint) => {
      isTrustedCalls.push([hostname, fingerprint]);
      return set.has(`${hostname.toLowerCase()}\u0000${fingerprint}`);
    },
    trust: (hostname, fingerprint) => {
      set.add(`${hostname.toLowerCase()}\u0000${fingerprint}`);
    },
  };
}

const SELF_SIGNED: PeerInfo = { version: 'TLS 1.3', selfSigned: true, fingerprint: 'bb:cc' };
const CA_VALID: PeerInfo = { version: 'TLS 1.3', selfSigned: false, fingerprint: 'dd:ee' };

function nativeRequestCalls(): Array<Record<string, unknown>> {
  return fake.calls
    .filter((call) => call.method === 'request')
    .map((call) => call.args[0] as Record<string, unknown>);
}

describe('getPeerFingerprint', () => {
  beforeEach(() => {
    fake.calls.length = 0;
    fake.state.probe = CA_VALID;
    fake.state.request = null;
  });

  it('returns the SHA-256 fingerprint for an https baseUrl', async () => {
    fake.state.probe = { version: 'TLS 1.2', selfSigned: true, fingerprint: 'ff:00' };
    expect(await getPeerFingerprint('https://192.168.1.50:8443')).toBe('ff:00');
    const probe = fake.calls.find((call) => call.method === 'getPeerFingerprint');
    expect(probe?.args).toEqual(['192.168.1.50', 8443, expect.any(Number)]);
  });

  it('defaults https port to 443 when the baseUrl omits it', async () => {
    expect(await getPeerFingerprint('https://torrserver.lan')).toBe('dd:ee');
    const probe = fake.calls.find((call) => call.method === 'getPeerFingerprint');
    expect(probe?.args[0]).toBe('torrserver.lan');
    expect(probe?.args[1]).toBe(443);
  });

  it('returns null for plaintext http (no native call)', async () => {
    expect(await getPeerFingerprint('http://127.0.0.1:8090')).toBeNull();
    expect(fake.calls.length).toBe(0);
  });

  it('returns null for an invalid baseUrl (no native call)', async () => {
    expect(await getPeerFingerprint('not a url')).toBeNull();
    expect(fake.calls.length).toBe(0);
  });

  it('returns null when the native probe fails', async () => {
    fake.state.probe = new Error('handshake failed');
    expect(await getPeerFingerprint('https://192.168.1.50:8443')).toBeNull();
  });

  it('returns null when the native probe yields an empty fingerprint', async () => {
    fake.state.probe = { version: 'TLS 1.3', selfSigned: true, fingerprint: '' };
    expect(await getPeerFingerprint('https://192.168.1.50:8443')).toBeNull();
  });
});

describe('createMobileHttpTransport', () => {
  beforeEach(() => {
    fake.calls.length = 0;
    fake.state.probe = CA_VALID;
    fake.state.request = null;
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('trusted self-signed fingerprint: request passes WITH Authorization and the pin', async () => {
    fake.state.probe = SELF_SIGNED;
    fake.state.request = {
      status: 200,
      headers: [{ name: 'Content-Type', value: 'text/plain' }],
      body: 'TorrServer',
      tls: SELF_SIGNED,
    };
    const trust = trustStore([['192.168.1.50', 'bb:cc']]);
    const transport = createMobileHttpTransport(memorySecretStore(), trust);
    const res = await transport.request({
      method: 'GET',
      url: 'https://192.168.1.50:8443/echo',
      headers: { Authorization: 'Basic dXNlcjpwYXNz' },
    });
    expect(res.status).toBe(200);
    expect(res.body).toBe('TorrServer');
    expect(res.tls).toEqual({ version: 'TLS 1.3', selfSigned: true, fingerprint: 'bb:cc' });
    // Authorization passes through untouched (unlike the client XHR transport).
    const sent = nativeRequestCalls()[0];
    expect(sent?.method).toBe('GET');
    expect(sent?.url).toBe('https://192.168.1.50:8443/echo');
    const headers = sent?.headers as Array<{ name: string; value: string }>;
    expect(headers).toContainEqual({ name: 'Authorization', value: 'Basic dXNlcjpwYXNz' });
    // The live fingerprint is pinned for the dispatch (TOCTOU-safe handshake check).
    expect(sent?.pinFingerprint).toBe('bb:cc');
    // Self-signed dispatches keep the trust-all client (review fix: trust-all
    // is reserved for self-signed peers).
    expect(sent?.trustMode).toBe('trustAll');
    expect(trust.isTrustedCalls).toContainEqual(['192.168.1.50', 'bb:cc']);
  });

  it('mismatch: untrusted self-signed + credentials fails closed WITHOUT dispatch', async () => {
    fake.state.probe = SELF_SIGNED;
    const trust = trustStore();
    const transport = createMobileHttpTransport(memorySecretStore(), trust);
    let caught: unknown = null;
    try {
      await transport.request({
        method: 'GET',
        url: 'https://192.168.1.50:8443/echo',
        headers: { Authorization: 'Basic dXNlcjpwYXNz' },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SelfSignedUntrustedError);
    expect((caught as SelfSignedUntrustedError).code).toBe('SELF_SIGNED_UNTRUSTED');
    // Credentials never reach the wire: no native request dispatched.
    expect(nativeRequestCalls().length).toBe(0);
  });

  it('mismatch detection is case-insensitive on the Authorization header name', async () => {
    fake.state.probe = SELF_SIGNED;
    const transport = createMobileHttpTransport(memorySecretStore(), trustStore());
    await expect(
      transport.request({
        method: 'GET',
        url: 'https://192.168.1.50:8443/echo',
        headers: { authorization: 'Basic dXNlcjpwYXNz' },
      }),
    ).rejects.toBeInstanceOf(SelfSignedUntrustedError);
    expect(nativeRequestCalls().length).toBe(0);
  });

  it('self-signed without credentials may reach the host (probe parity), untrusted', async () => {
    fake.state.probe = SELF_SIGNED;
    fake.state.request = {
      status: 200,
      headers: [],
      body: 'TorrServer',
      tls: SELF_SIGNED,
    };
    const trust = trustStore(); // nothing trusted
    const transport = createMobileHttpTransport(memorySecretStore(), trust);
    const res = await transport.request({ method: 'GET', url: 'https://192.168.1.50:8443/echo' });
    expect(res.status).toBe(200);
    expect(res.tls?.selfSigned).toBe(true);
    expect(res.tls?.fingerprint).toBe('bb:cc');
    // Unauthenticated probes still pin the observed fingerprint.
    expect(nativeRequestCalls()[0]?.pinFingerprint).toBe('bb:cc');
    expect(nativeRequestCalls()[0]?.trustMode).toBe('trustAll');
    expect(trust.isTrustedCalls.length).toBe(0);
  });

  it('CA-valid certificate: no trust lookup, request dispatched on the validated client', async () => {
    fake.state.probe = CA_VALID;
    fake.state.request = {
      status: 401,
      headers: [],
      body: '',
      tls: CA_VALID,
    };
    const trust = trustStore();
    const transport = createMobileHttpTransport(memorySecretStore(), trust);
    const res = await transport.request({
      method: 'GET',
      url: 'https://torrserver.lan/echo',
      headers: { Authorization: 'Basic dXNlcjpwYXNz' },
    });
    expect(res.status).toBe(401);
    expect(trust.isTrustedCalls.length).toBe(0);
    expect(res.tls).toEqual({ version: 'TLS 1.3', selfSigned: false, fingerprint: 'dd:ee' });
    // Review fix: a CA-valid dispatch must request the platform-default
    // (validated, real chain-validation) client — never the trust-all
    // verifier — so a forged-issuer cert fails the handshake before
    // credentials go out. No pin is set for validated dispatches.
    const sent = nativeRequestCalls()[0];
    expect(sent?.trustMode).toBe('validated');
    expect(sent?.pinFingerprint).toBeUndefined();
  });

  it('credentials over TLS < 1.2 are rejected before dispatch (parity with assertTransportSecurity)', async () => {
    fake.state.probe = { version: 'TLS 1.1', selfSigned: false, fingerprint: 'dd:ee' };
    const transport = createMobileHttpTransport(memorySecretStore(), trustStore());
    await expect(
      transport.request({
        method: 'GET',
        url: 'https://torrserver.lan/echo',
        headers: { Authorization: 'Basic dXNlcjpwYXNz' },
      }),
    ).rejects.toBeInstanceOf(InsecureTransportError);
    expect(nativeRequestCalls().length).toBe(0);
  });

  it('plaintext http routes through the native request with allowPlainHttp, no TLS info', async () => {
    fake.state.request = {
      status: 200,
      headers: [{ name: 'Content-Type', value: 'text/plain' }],
      body: '8.2',
    };
    const transport = createMobileHttpTransport(memorySecretStore(), trustStore());
    const res = await transport.request({
      method: 'GET',
      url: 'http://127.0.0.1:8090/echo',
      headers: { Accept: '*/*' },
    });
    expect(res.status).toBe(200);
    expect(res.body).toBe('8.2');
    expect(res.tls).toBeUndefined();
    expect(res.headers['content-type']).toBe('text/plain');
    // CodeRabbit PR #85: plaintext no longer goes through global fetch (RN
    // fetch has no redirect option); it is dispatched via OkHttp with
    // followRedirects(false) - the native call must carry allowPlainHttp, and
    // no probe happens (there is no TLS handshake to probe).
    const requestCalls = nativeRequestCalls();
    expect(requestCalls.length).toBe(1);
    expect(requestCalls[0]?.allowPlainHttp).toBe(true);
    expect(requestCalls[0]?.method).toBe('GET');
    expect(String(requestCalls[0]?.url)).toContain('127.0.0.1:8090/echo');
    expect(fake.calls.filter((call) => call.method === 'getPeerFingerprint').length).toBe(0);
  });

  it('native request failure rejects as a network error (no credentials leak in message)', async () => {
    fake.state.probe = CA_VALID;
    fake.state.request = new Error('connection reset');
    const transport = createMobileHttpTransport(memorySecretStore(), trustStore());
    await expect(
      transport.request({
        method: 'GET',
        url: 'https://torrserver.lan/echo',
        headers: { Authorization: 'Basic dXNlcjpwYXNz' },
      }),
    ).rejects.toBeInstanceOf(TorrServerNetworkError);
  });

  it('native probe failure rejects as a network error', async () => {
    fake.state.probe = new Error('handshake failed');
    const transport = createMobileHttpTransport(memorySecretStore(), trustStore());
    await expect(
      transport.request({ method: 'GET', url: 'https://torrserver.lan/echo' }),
    ).rejects.toBeInstanceOf(TorrServerNetworkError);
  });

  it('an invalid request URL is rejected without any native call', async () => {
    const transport = createMobileHttpTransport(memorySecretStore(), trustStore());
    await expect(
      transport.request({ method: 'GET', url: 'ftp://torrserver.lan' }),
    ).rejects.toBeInstanceOf(TorrServerUrlError);
    expect(fake.calls.length).toBe(0);
  });

  it('response headers are lower-cased (client XHR / fetch parity)', async () => {
    fake.state.probe = CA_VALID;
    fake.state.request = {
      status: 200,
      headers: [
        { name: 'Content-Type', value: 'text/plain' },
        { name: 'X-TorrServer-Version', value: '8.2' },
      ],
      body: '8.2',
      tls: CA_VALID,
    };
    const transport = createMobileHttpTransport(memorySecretStore(), trustStore());
    const res = await transport.request({ method: 'GET', url: 'https://torrserver.lan/echo' });
    expect(res.headers['content-type']).toBe('text/plain');
    expect(res.headers['x-torrserver-version']).toBe('8.2');
  });

  it('response tls reflects the dispatch response, not the probe (PR #85)', async () => {
    // Probe (self-signed, trusted) and dispatch response carry DIFFERENT
    // certificates: the reported tls must be the response's, so a peer that
    // swaps its certificate between probe and dispatch cannot report the
    // stale probe fingerprint.
    fake.state.probe = SELF_SIGNED;
    fake.state.request = {
      status: 200,
      headers: [],
      body: '8.2',
      tls: CA_VALID,
    };
    const transport = createMobileHttpTransport(
      memorySecretStore(),
      trustStore([['torrserver.lan', SELF_SIGNED.fingerprint]]),
    );
    const res = await transport.request({ method: 'GET', url: 'https://torrserver.lan/echo' });
    expect(res.tls?.fingerprint).toBe(CA_VALID.fingerprint);
    expect(res.tls?.selfSigned).toBe(false);
  });
});