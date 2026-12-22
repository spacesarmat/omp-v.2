// Backend config tests (app-wiring spec Task 4).
import { describe, expect, it } from 'vitest';
import type { StorageLike } from '../settings/settings';
import {
  createBackendConfig,
  BACKEND_CONFIG_STORAGE_KEY,
} from './backendConfig';

function makeStorage(): {
  data: Map<string, string>;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
} {
  const data = new Map<string, string>();
  return {
    data,
    getItem(key: string): string | null {
      return data.get(key) ?? null;
    },
    setItem(key: string, value: string): void {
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
    expect(config.setBaseUrl('http://h/')).toBe(true);
    expect(config.get().baseUrl).toBe('http://h');
    // not doubled on repeated save
    expect(config.setBaseUrl('http://h/')).toBe(true);
    expect(config.get().baseUrl).toBe('http://h');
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
});
