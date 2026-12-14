import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RETRY_WITHOUT_CREDENTIALS,
  assertTransportSecurity,
  classifyAuthFailure,
  createBasicAuthHeader,
} from './auth.js';
import { InsecureTransportError, SelfSignedUntrustedError, TorrServerAuthError } from './errors.js';
import { parseBaseUrl } from './url.js';
import { MemoryFingerprintTrustStore } from './transport.js';

const credentials = { user: 'admin', password: 's3cret' };

function url(input: string): URL {
  return parseBaseUrl(input);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('createBasicAuthHeader', () => {
  it('builds the Basic header from the pair', () => {
    expect(createBasicAuthHeader(credentials)).toBe(`Basic ${btoa('admin:s3cret')}`);
  });

  it('encodes non-ASCII credentials as UTF-8', () => {
    const header = createBasicAuthHeader({ user: 'юзер', password: 'пароль' });
    const binary = atob(header.slice('Basic '.length));
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
    expect(new TextDecoder().decode(bytes)).toBe('юзер:пароль');
  });

  it('never logs the credentials', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    createBasicAuthHeader(credentials);
    for (const spy of [log, error, warn, debug]) {
      for (const call of spy.mock.calls) {
        expect(String(call[0] ?? '')).not.toContain('s3cret');
      }
    }
  });
});

describe('assertTransportSecurity', () => {
  it('blocks credentials over HTTP on non-loopback hosts', () => {
    expect(() =>
      assertTransportSecurity(url('http://192.168.1.5:8090'), undefined, { hasCredentials: true }),
    ).toThrow(InsecureTransportError);
  });

  it('allows credentials over HTTP on loopback', () => {
    expect(() =>
      assertTransportSecurity(url('http://127.0.0.1:8090'), undefined, { hasCredentials: true }),
    ).not.toThrow();
    expect(() =>
      assertTransportSecurity(url('http://[::1]:8090'), undefined, { hasCredentials: true }),
    ).not.toThrow();
  });

  it('allows HTTP without credentials on non-loopback (probes)', () => {
    expect(() =>
      assertTransportSecurity(url('http://192.168.1.5:8090'), undefined, { hasCredentials: false }),
    ).not.toThrow();
  });

  it('rejects TLS 1.0/1.1 even without credentials', () => {
    for (const version of ['TLS 1.0', 'TLS 1.1', 'TLSv1.0', 'TLSv1.1']) {
      expect(() =>
        assertTransportSecurity(url('https://host:8090'), { version }, { hasCredentials: false }),
      ).toThrow(InsecureTransportError);
    }
  });

  it('accepts TLS 1.2 and 1.3', () => {
    expect(() =>
      assertTransportSecurity(url('https://host:8090'), { version: 'TLS 1.2' }, { hasCredentials: true }),
    ).not.toThrow();
    expect(() =>
      assertTransportSecurity(url('https://host:8090'), { version: 'TLS 1.3' }, { hasCredentials: true }),
    ).not.toThrow();
  });

  it('fails closed on unparseable TLS version strings', () => {
    expect(() =>
      assertTransportSecurity(url('https://host:8090'), { version: 'unknown' }, { hasCredentials: false }),
    ).toThrow(InsecureTransportError);
  });

  it('blocks self-signed certificates without fingerprint when credentials are used', () => {
    expect(() =>
      assertTransportSecurity(
        url('https://host:8090'),
        { version: 'TLS 1.2', selfSigned: true },
        { hasCredentials: true },
      ),
    ).toThrow(InsecureTransportError);
  });

  it('blocks self-signed certificates with unconfirmed fingerprint', () => {
    const trust = new MemoryFingerprintTrustStore();
    expect(() =>
      assertTransportSecurity(
        url('https://host:8090'),
        { version: 'TLS 1.2', selfSigned: true, fingerprint: 'AA:BB' },
        { hasCredentials: true, trust },
      ),
    ).toThrow(SelfSignedUntrustedError);
  });

  it('allows self-signed certificates after explicit fingerprint confirmation', () => {
    const trust = new MemoryFingerprintTrustStore();
    trust.trust('host', 'AA:BB');
    expect(() =>
      assertTransportSecurity(
        url('https://host:8090'),
        { version: 'TLS 1.2', selfSigned: true, fingerprint: 'AA:BB' },
        { hasCredentials: true, trust },
      ),
    ).not.toThrow();
  });

  it('allows self-signed certificates without credentials (probe reaches self_signed status)', () => {
    expect(() =>
      assertTransportSecurity(
        url('https://host:8090'),
        { version: 'TLS 1.2', selfSigned: true, fingerprint: 'AA:BB' },
        { hasCredentials: false },
      ),
    ).not.toThrow();
  });
});

describe('classifyAuthFailure', () => {
  it('throws TorrServerAuthError on 401', () => {
    expect(() => classifyAuthFailure(401)).toThrow(TorrServerAuthError);
  });

  it('passes other statuses through', () => {
    expect(() => classifyAuthFailure(200)).not.toThrow();
    expect(() => classifyAuthFailure(404)).not.toThrow();
    expect(() => classifyAuthFailure(500)).not.toThrow();
  });
});

describe('retry policy', () => {
  it('never retries without credentials', () => {
    expect(RETRY_WITHOUT_CREDENTIALS).toBe(false);
  });
});