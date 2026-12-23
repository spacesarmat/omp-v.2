// Tests for the shared app CSPRNG source (fail-closed contract).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appRandomSource } from './csprng';

describe('appRandomSource', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('throws when crypto.getRandomValues is unavailable (fail-closed)', () => {
    vi.stubGlobal('crypto', {});
    const dest = new Uint8Array(16);
    expect(() => appRandomSource(dest)).toThrow(
      'device-id store: crypto.getRandomValues is unavailable',
    );
  });

  it('fills dest via crypto.getRandomValues when available', () => {
    vi.stubGlobal('crypto', {
      getRandomValues(dest: Uint8Array): Uint8Array {
        for (let i = 0; i < dest.length; i += 1) {
          dest[i] = (i * 7 + 3) & 0xff;
        }
        return dest;
      },
    });
    const dest = new Uint8Array(4);
    appRandomSource(dest);
    expect(Array.from(dest)).toEqual([3, 10, 17, 24]);
  });
});
