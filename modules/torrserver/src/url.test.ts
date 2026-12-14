import { describe, expect, it } from 'vitest';
import { TorrServerUrlError } from './errors.js';
import { buildStreamUrl, isLoopbackHost, normalizeBaseUrl, parseBaseUrl } from './url.js';

describe('normalizeBaseUrl', () => {
  it('strips the trailing slash', () => {
    expect(normalizeBaseUrl('http://host:8090/')).toBe('http://host:8090');
  });

  it('applies default port 8090 for http without explicit port', () => {
    expect(normalizeBaseUrl('http://host')).toBe('http://host:8090');
    expect(normalizeBaseUrl('http://host/')).toBe('http://host:8090');
  });

  it('does not force port 8090 for https', () => {
    expect(normalizeBaseUrl('https://host')).toBe('https://host');
  });

  it('keeps explicit ports and subpaths', () => {
    expect(normalizeBaseUrl('http://host:9000/')).toBe('http://host:9000');
    expect(normalizeBaseUrl('http://host:8090/base/')).toBe('http://host:8090/base');
  });

  it('supports IPv4 hosts', () => {
    expect(normalizeBaseUrl('http://192.168.1.10:8090/')).toBe('http://192.168.1.10:8090');
  });

  it('supports IPv6 hosts in brackets', () => {
    expect(normalizeBaseUrl('http://[::1]:8090/')).toBe('http://[::1]:8090');
    expect(normalizeBaseUrl('http://[fe80::1]/')).toBe('http://[fe80::1]:8090');
  });

  it('rejects file: and javascript: schemes', () => {
    expect(() => normalizeBaseUrl('file:///etc/passwd')).toThrow(TorrServerUrlError);
    expect(() => normalizeBaseUrl('javascript:alert(1)')).toThrow(TorrServerUrlError);
    expect(() => normalizeBaseUrl('data:text/plain,x')).toThrow(TorrServerUrlError);
  });

  it('rejects empty host and unparsable input', () => {
    expect(() => normalizeBaseUrl('http://')).toThrow(TorrServerUrlError);
    expect(() => normalizeBaseUrl('not a url')).toThrow(TorrServerUrlError);
    expect(() => normalizeBaseUrl('')).toThrow(TorrServerUrlError);
  });

  it('rejects embedded credentials in the URL', () => {
    expect(() => normalizeBaseUrl('http://dummyuser:dummypass@host:8090')).toThrow(TorrServerUrlError);
  });

  it('error messages never echo the input (may contain secrets)', () => {
    try {
      normalizeBaseUrl('http://fakeuser:fakepassword@host');
      expect.unreachable('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(TorrServerUrlError);
      expect((error as Error).message).not.toContain('fakepassword');
    }
  });
});

describe('parseBaseUrl', () => {
  it('returns a URL with the default port applied', () => {
    const url = parseBaseUrl('http://host:8090/');
    expect(url.protocol).toBe('http:');
    expect(url.hostname).toBe('host');
    expect(url.port).toBe('8090');
  });
});

describe('isLoopbackHost', () => {
  it('accepts 127.0.0.1 and ::1 (bracketed or not)', () => {
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isLoopbackHost('::1')).toBe(true);
    expect(isLoopbackHost('[::1]')).toBe(true);
  });

  it('rejects LAN and other hosts', () => {
    expect(isLoopbackHost('192.168.1.5')).toBe(false);
    expect(isLoopbackHost('localhost')).toBe(false);
    expect(isLoopbackHost('example.com')).toBe(false);
  });
});

describe('buildStreamUrl', () => {
  it('builds /stream with URL-encoded params', () => {
    expect(buildStreamUrl('http://host:8090', 'aa bb', 2)).toBe(
      'http://host:8090/stream?link=aa%20bb&index=2&play=',
    );
  });

  it('accepts a URL instance', () => {
    const base = parseBaseUrl('http://host:8090/');
    expect(buildStreamUrl(base, 'abc123', 0)).toBe(
      'http://host:8090/stream?link=abc123&index=0&play=',
    );
  });

  it('encodes special characters in the hash', () => {
    expect(buildStreamUrl('http://host:8090', 'a/b?c&d', 1)).toBe(
      'http://host:8090/stream?link=a%2Fb%3Fc%26d&index=1&play=',
    );
  });

  it('rejects empty hash and invalid fileIndex', () => {
    expect(() => buildStreamUrl('http://host:8090', '', 0)).toThrow(TorrServerUrlError);
    expect(() => buildStreamUrl('http://host:8090', 'abc', -1)).toThrow(TorrServerUrlError);
    expect(() => buildStreamUrl('http://host:8090', 'abc', 1.5)).toThrow(TorrServerUrlError);
  });
});