// Device ID store tests (app-wiring spec Task 3).
import { describe, expect, it } from 'vitest';
import {
  createDeviceIdStore,
  DEVICE_ID_STORAGE_KEY,
} from './deviceId';

function makeStorage(throws = false): {
  data: Map<string, string>;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
} {
  const data = new Map<string, string>();
  return {
    data,
    getItem(key: string): string | null {
      if (throws) {
        throw new Error('storage boom');
      }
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

describe('createDeviceIdStore', () => {
  it('generates a UUIDv7 on first get, persists it, reuses on second get', () => {
    const storage = makeStorage();
    let calls = 0;
    const store = createDeviceIdStore({
      storage,
      uuid: () => {
        calls += 1;
        return 'test-id-1';
      },
    });
    const first = store.get();
    const second = store.get();
    expect(first).toBe('test-id-1');
    expect(second).toBe('test-id-1');
    expect(calls).toBe(1);
    expect(storage.data.get(DEVICE_ID_STORAGE_KEY)).toBe('test-id-1');
  });

  it('default generator saves and reloads the same UUIDv7 across stores', () => {
    const storage = makeStorage();
    const firstId = createDeviceIdStore({ storage }).get();
    // valid UUIDv7 shape
    expect(firstId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    // second store on the same storage reloads the same id
    const secondId = createDeviceIdStore({ storage }).get();
    expect(secondId).toBe(firstId);
    // persisted value matches
    expect(storage.data.get(DEVICE_ID_STORAGE_KEY)).toBe(firstId);
  });

  it('accepts a persisted UUIDv4 id (backward compat)', () => {
    const storage = makeStorage();
    const v4 = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
    storage.data.set(DEVICE_ID_STORAGE_KEY, v4);
    const store = createDeviceIdStore({ storage });
    expect(store.get()).toBe(v4);
    expect(storage.data.get(DEVICE_ID_STORAGE_KEY)).toBe(v4);
  });

  it('accepts a persisted UUIDv7 id', () => {
    const storage = makeStorage();
    const v7 = '018f4b32-1c9e-7c5a-8b2f-3d4e5f607182';
    storage.data.set(DEVICE_ID_STORAGE_KEY, v7);
    const store = createDeviceIdStore({ storage });
    expect(store.get()).toBe(v7);
    expect(storage.data.get(DEVICE_ID_STORAGE_KEY)).toBe(v7);
  });

  it('damaged persisted value is regenerated and rewritten', () => {
    const storage = makeStorage();
    storage.data.set(DEVICE_ID_STORAGE_KEY, '{');
    let calls = 0;
    const store = createDeviceIdStore({
      storage,
      uuid: () => {
        calls += 1;
        return 'recovered-id';
      },
    });
    expect(store.get()).toBe('recovered-id');
    expect(calls).toBe(1);
    expect(storage.data.get(DEVICE_ID_STORAGE_KEY)).toBe('recovered-id');
    // stable after recovery
    expect(store.get()).toBe('recovered-id');
    expect(calls).toBe(1);
  });

  it('empty / non-string persisted value is regenerated', () => {
    const storage = makeStorage();
    storage.data.set(DEVICE_ID_STORAGE_KEY, '');
    let calls = 0;
    const store = createDeviceIdStore({
      storage,
      uuid: () => {
        calls += 1;
        return 'x';
      },
    });
    expect(store.get()).toBe('x');
    expect(calls).toBe(1);
    storage.data.set(DEVICE_ID_STORAGE_KEY, 123 as unknown as string);
    const store2 = createDeviceIdStore({
      storage,
      uuid: () => 'y',
    });
    expect(store2.get()).toBe('y');
  });

  it('without storage id is stable within process, uuid called once', () => {
    let calls = 0;
    const store = createDeviceIdStore({
      uuid: () => {
        calls += 1;
        return 'no-storage-id';
      },
    });
    expect(store.get()).toBe('no-storage-id');
    expect(store.get()).toBe('no-storage-id');
    expect(calls).toBe(1);
  });

  it('throwing storage does not throw, id generated in memory', () => {
    const storage = makeStorage(true);
    const store = createDeviceIdStore({ storage, uuid: () => 'mem-id' });
    expect(() => store.get()).not.toThrow();
    expect(store.get()).toBe('mem-id');
  });
});
