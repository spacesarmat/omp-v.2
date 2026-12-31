import { describe, expect, it } from 'vitest';
import type { SecretStore } from '@omp/torrserver';
import { createDeviceIdStore, DEVICE_ID_SECRET_REF } from './deviceId';

function createMemorySecrets(): SecretStore & {
  dump(): Map<string, string>;
} {
  const map = new Map<string, string>();
  return {
    put: async (ref, secret) => {
      map.set(ref, secret);
    },
    get: async (ref) => map.get(ref),
    delete: async (ref) => {
      map.delete(ref);
    },
    dump: () => map,
  };
}

function countingRandomSource(): {
  randomSource: (dest: Uint8Array) => void;
  calls: () => number;
} {
  let calls = 0;
  return {
    randomSource: (dest: Uint8Array) => {
      calls += 1;
      for (let i = 0; i < dest.length; i += 1) {
        dest[i] = (calls * 37 + i * 11) & 0xff;
      }
    },
    calls: () => calls,
  };
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('createDeviceIdStore', () => {
  it('generates a UUIDv7, persists it under omp.device.v1 and reuses it', async () => {
    const secrets = createMemorySecrets();
    const random = countingRandomSource();
    const store = createDeviceIdStore({
      secrets,
      randomSource: random.randomSource,
    });

    const first = await store.get();
    expect(first).toMatch(UUID_RE);
    expect(first[14]).toBe('7');
    expect(secrets.dump().get(DEVICE_ID_SECRET_REF)).toBe(first);

    const callsAfterFirst = random.calls();
    const second = await store.get();
    expect(second).toBe(first);
    expect(random.calls()).toBe(callsAfterFirst);

    // A fresh process (new store over the same secrets) reuses the persisted id.
    const reopened = createDeviceIdStore({
      secrets,
      randomSource: random.randomSource,
    });
    expect(await reopened.get()).toBe(first);
  });

  it('accepts an existing v4 id and regenerates damaged values', async () => {
    const secrets = createMemorySecrets();
    const v4 = '3f2b8c4e-1a2b-4c3d-9e8f-0a1b2c3d4e5f';
    await secrets.put(DEVICE_ID_SECRET_REF, v4);
    const random = countingRandomSource();
    const store = createDeviceIdStore({
      secrets,
      randomSource: random.randomSource,
    });
    expect(await store.get()).toBe(v4);

    await secrets.put(DEVICE_ID_SECRET_REF, 'garbage');
    const regenerated = await createDeviceIdStore({
      secrets,
      randomSource: random.randomSource,
    }).get();
    expect(regenerated).not.toBe('garbage');
    expect(regenerated).toMatch(UUID_RE);
    expect(secrets.dump().get(DEVICE_ID_SECRET_REF)).toBe(regenerated);
  });

  it('is fail-closed when the CSPRNG throws (nothing persisted)', async () => {
    const secrets = createMemorySecrets();
    const store = createDeviceIdStore({
      secrets,
      randomSource: () => {
        throw new Error('no csprng');
      },
    });
    await expect(store.get()).rejects.toThrow('no csprng');
    expect(secrets.dump().size).toBe(0);
  });
});
