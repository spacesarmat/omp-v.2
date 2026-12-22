// Device ID store (app-wiring spec Task 3). Persistent device id (UUIDv7)
// generated once per installation under omp.device.v1. Reuses defaultUuid7
// from @omp/userdata (fail-closed CSPRNG, Chromium 53 baseline).
//
// Chromium 53 baseline: no optional chaining, no nullish coalescing, no
// object spread; Object.assign instead.

import { defaultUuid7 } from '@omp/userdata';
import type { StorageLike } from '../settings/settings';

export const DEVICE_ID_STORAGE_KEY = 'omp.device.v1';

export interface DeviceIdStore {
  get(): string;
}

export interface CreateDeviceIdStoreOptions {
  storage?: StorageLike;
  key?: string;
  uuid?: () => string;
}

// UUIDv7 (RFC 9562), same shape as defaultUuid7 output and profiles in
// @omp/userdata (profiles.test.ts UUID7_RE). Garbage persisted values are
// regenerated, not trusted.
const UUID7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function isValidDeviceId(value: unknown): value is string {
  return typeof value === 'string' && UUID7_RE.test(value);
}

function readPersistedDeviceId(storage: StorageLike, key: string): string | null {
  let raw: string | null;
  try {
    raw = storage.getItem(key);
  } catch (error) {
    void error;
    return null;
  }
  if (raw === null || raw === '') {
    return null;
  }
  return isValidDeviceId(raw) ? raw : null;
}

export function createDeviceIdStore(
  opts?: CreateDeviceIdStoreOptions,
): DeviceIdStore {
  const storage = opts && opts.storage ? opts.storage : null;
  const key = (opts && opts.key) || DEVICE_ID_STORAGE_KEY;
  const injectedUuid = opts && opts.uuid ? opts.uuid : undefined;
  let cached: string | null = storage
    ? readPersistedDeviceId(storage, key)
    : null;
  // defaultUuid7() is a factory (() => () => string); call it lazily on
  // first get() - never in the constructor, so the store can be created
  // universally (defaultUuid7() throws without a CSPRNG).
  let defaultGenerator: (() => string) | undefined;

  return {
    get(): string {
      if (cached !== null) {
        return cached;
      }
      let gen: () => string;
      if (injectedUuid !== undefined) {
        gen = injectedUuid;
      } else {
        if (defaultGenerator === undefined) {
          defaultGenerator = defaultUuid7();
        }
        gen = defaultGenerator;
      }
      const next = gen();
      cached = next;
      if (storage) {
        try {
          storage.setItem(key, next);
        } catch (error) {
          void error;
        }
      }
      return cached;
    },
  };
}
