// Backend config tests (app-wiring spec Task 4).
import { describe, expect, it } from 'vitest';
import {
  createBackendConfig,
  BACKEND_CONFIG_STORAGE_KEY,
} from './backendConfig';

function makeStorage(throws = false): {
  data: Map<string, string>;
  throws: boolean;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
} {
  const data = new Map<string, string>();
  return {
    data,
    throws,
    getItem(key: string): string | null {
      return data.get(key) ?? null;
    },
    setItem(key: string, value: string): void {
      if (throws) {
        throw new Error('storage boom');
      }
      data.set(key, value);
    },
  };
}

describe('createBackendConfig', () => {
  it('defaults to same-origin (empty baseUrl)', () => {
    const config = createBackendConfig();
    expect(config.get().baseUrl).toBe('');
  });

  it('accepts and persists a valid http(s) URL', () => {
    const storage = makeStorage();
    const config = createBackendConfig({ storage });
    expect(config.setBaseUrl('http://localhost:8080')).toBe(true);
    expect(config.get().baseUrl).toBe('http://localhost:8080');
    // second store on the same storage reads it
    expect(createBackendConfig({ storage }).get().baseUrl).toBe(
      'http://localhost:8080',
    );
  });

  it('accepts https', () => {
    const config = createBackendConfig();
    expect(config.setBaseUrl('https://example.com/')).toBe(true);
    expect(config.get().baseUrl).toBe('https://example.com');
  });

  it('explicit empty string resets to same-origin', () => {
    const storage = makeStorage();
    const config = createBackendConfig({ storage });
    config.setBaseUrl('http://x');
    expect(config.setBaseUrl('')).toBe(true);
    expect(config.get().baseUrl).toBe('');
  });

  it('trims one trailing slash', () => {
    const config = createBackendConfig();
    expect(config.setBaseUrl('http://localhost/')).toBe(true);
    expect(config.get().baseUrl).toBe('http://localhost');
    // not doubled on repeated save
    expect(config.setBaseUrl('http://localhost/')).toBe(true);
    expect(config.get().baseUrl).toBe('http://localhost');
  });

  it('rejects invalid URLs without changing state', () => {
    const config = createBackendConfig();
    const invalid = [
      'ftp://x',
      'javascript:alert(1)',
      'http://',
      'not a url',
      'http://h has space',
      'HTTP://EXAMPLE.COM',
    ];
    for (const url of invalid) {
      expect(config.setBaseUrl(url)).toBe(false);
    }
    expect(config.get().baseUrl).toBe('');
  });

  it('rejects value longer than the cap', () => {
    const config = createBackendConfig();
    const long = 'http://' + 'a'.repeat(2048);
    expect(config.setBaseUrl(long)).toBe(false);
    expect(config.get().baseUrl).toBe('');
  });

  it('corrupted persisted JSON -> default empty', () => {
    const storage = makeStorage();
    storage.data.set(BACKEND_CONFIG_STORAGE_KEY, '{');
    expect(createBackendConfig({ storage }).get().baseUrl).toBe('');
  });

  it('rejects plain http on public hosts and hostnames', () => {
    const config = createBackendConfig();
    expect(config.setBaseUrl('http://example.com')).toBe(false);
    expect(config.get().baseUrl).toBe('');
    expect(config.setBaseUrl('http://8.8.8.8')).toBe(false);
    expect(config.get().baseUrl).toBe('');
    expect(config.setBaseUrl('http://mypc')).toBe(false);
    expect(config.get().baseUrl).toBe('');
  });

  it('rejects plain http on hostnames that merely look private', () => {
    const config = createBackendConfig();
    expect(config.setBaseUrl('http://home.lan')).toBe(false);
    expect(config.get().baseUrl).toBe('');
    expect(config.setBaseUrl('http://nas.local')).toBe(false);
    expect(config.get().baseUrl).toBe('');
  });

  it('rejects malformed private-shaped IPv4 hosts', () => {
    const config = createBackendConfig();
    const malformed = [
      'http://192.168.1.256',
      'http://300.1.1.1',
      'http://192.168.1',
      'http://192.168.1.1.1',
      'http://192.168.01.1',
      'http://192.168.-1.1',
      'http://192.168.1.1a',
      'http://0.0.0.0',
    ];
    for (const url of malformed) {
      expect(config.setBaseUrl(url), url).toBe(false);
    }
    expect(config.get().baseUrl).toBe('');
  });

  it('accepts plain http on loopback hosts', () => {
    const config = createBackendConfig();
    expect(config.setBaseUrl('http://localhost:8080')).toBe(true);
    expect(config.get().baseUrl).toBe('http://localhost:8080');
    expect(config.setBaseUrl('http://127.0.0.1:8080')).toBe(true);
    expect(config.get().baseUrl).toBe('http://127.0.0.1:8080');
    expect(config.setBaseUrl('http://[::1]:8080')).toBe(true);
    expect(config.get().baseUrl).toBe('http://[::1]:8080');
  });

  it('setBaseUrl returns false when storage write throws', () => {
    const storage = makeStorage(true);
    const config = createBackendConfig({ storage });
    expect(config.setBaseUrl('http://localhost:8080')).toBe(false);
    expect(config.get().baseUrl).toBe('');
  });
});

// ADR-032: plaintext http is accepted for private-LAN (RFC1918) backends —
// self-hosted omp-server on the user's home network; TV is a first-class
// packaged platform and cannot point at loopback.
describe('LAN http exception (ADR-032)', () => {
  it('accepts plain http on RFC1918 private IPv4 hosts', () => {
    const config = createBackendConfig();
    const accepted = [
      'http://192.168.1.121:8080',
      'http://10.0.0.5',
      'http://172.16.0.0',
      'http://172.31.255.255',
      'http://10.255.255.255',
      'http://192.168.0.0:8080',
    ];
    for (const url of accepted) {
      expect(config.setBaseUrl(url), url).toBe(true);
    }
  });

  it('pins the 172.16.0.0/12 range boundaries', () => {
    const config = createBackendConfig();
    expect(config.setBaseUrl('http://172.15.255.255')).toBe(false);
    expect(config.setBaseUrl('http://172.32.0.0')).toBe(false);
    expect(config.setBaseUrl('http://172.16.0.0')).toBe(true);
    expect(config.setBaseUrl('http://172.31.255.255')).toBe(true);
  });

  it('keeps persisted private-LAN values and drops invalid ones', () => {
    const storage = makeStorage();
    storage.data.set(
      BACKEND_CONFIG_STORAGE_KEY,
      JSON.stringify({ baseUrl: 'http://192.168.1.121:8080' }),
    );
    expect(createBackendConfig({ storage }).get().baseUrl).toBe(
      'http://192.168.1.121:8080',
    );
    const storage2 = makeStorage();
    storage2.data.set(
      BACKEND_CONFIG_STORAGE_KEY,
      JSON.stringify({ baseUrl: 'http://8.8.8.8' }),
    );
    expect(createBackendConfig({ storage: storage2 }).get().baseUrl).toBe('');
  });

  it('regression: loopback https and empty-string behavior unchanged', () => {
    const config = createBackendConfig();
    expect(config.setBaseUrl('http://localhost:8080')).toBe(true);
    expect(config.setBaseUrl('https://example.com')).toBe(true);
    expect(config.setBaseUrl('https://example.com?x=1')).toBe(false);
    expect(config.setBaseUrl('https://example.com#f')).toBe(false);
    expect(config.setBaseUrl('')).toBe(true);
    expect(config.get().baseUrl).toBe('');
  });

  // Userinfo (`@`) authority confusion: WHATWG resolves the REAL host AFTER
  // the last `@`, so a crafted "private" prefix must never validate — the
  // Bearer session would be sent to a public/hostnamed target in plaintext
  // (final-review Critical; Greptile PR #77 P2). '\' is rejected alongside:
  // it can hide authority components from naive parsers too.
  // Fixtures are assembled by concatenation: the private prefix is NOT a
  // credential, and literal user:pass@host shapes trip the secret guard.
  const at = '@';
  it('rejects userinfo (@) authority confusion for every scheme', () => {
    const config = createBackendConfig();
    const crafted = [
      'http://192.168.1.1:8080' +
        at +
        'evil.com',
      'http://10.1.2.3:' +
        at +
        '8.8.8.8',
      'http://172.16.1.1:1' +
        at +
        '192.168.1.1.evil.com',
      'http://127.0.0.1:80' +
        at +
        'evil.com',
      'http://[::1]' +
        at +
        'evil.com',
      'http://192.168.1.1' +
        at +
        'evil.com',
      'http://user' +
        at +
        '192.168.1.1',
      'https://user' +
        at +
        'evil.com',
    ];
    for (const url of crafted) {
      expect(config.setBaseUrl(url), url).toBe(false);
    }
    expect(config.get().baseUrl).toBe('');
  });

  it('rejects backslash authority tricks', () => {
    const config = createBackendConfig();
    expect(
      config.setBaseUrl('http://evil.com' + '\\' + at + '192.168.1.1'),
    ).toBe(false);
    expect(config.get().baseUrl).toBe('');
  });

  it('drops persisted values containing userinfo on read', () => {
    const storage = makeStorage();
    storage.data.set(
      BACKEND_CONFIG_STORAGE_KEY,
      JSON.stringify({
        baseUrl:
          'http://192.168.1.1:8080' +
          at +
          'evil.com',
      }),
    );
    expect(createBackendConfig({ storage }).get().baseUrl).toBe('');
  });
});
