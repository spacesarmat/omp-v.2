// Device ID store (app-wiring spec Task 3). Persistent device id generated
// once per installation under omp.device.v1.
//
// Chromium 53 baseline: no BigInt (older TVs cannot run it — Greptile P1),
// so a UUIDv4 over crypto.getRandomValues is used instead of @omp/userdata's
// UUIDv7. The device id only needs to be unique/random; the server accepts
// any non-empty string (verified backend/internal/userdata/devices.go:262).
// crypto.getRandomValues is available on Chromium 53 (verified in V8).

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

function hex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i];
    if (b === undefined) {
      continue;
    }
    out += (b >>> 4).toString(16) + (b & 0x0f).toString(16);
  }
  return out;
}

function createRandomUuid(): string {
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    // Fail-closed: no CSPRNG means no usable device id.
    throw new Error('device-id store: crypto.getRandomValues is unavailable');
  }
  // UUIDv4: set version (4) in byte 6, variant (10xx) in byte 8.
  const b6 = bytes[6];
  if (b6 === undefined) {
    throw new Error('device-id store: unexpected byte array');
  }
  const b8 = bytes[8];
  if (b8 === undefined) {
    throw new Error('device-id store: unexpected byte array');
  }
  bytes[6] = (b6 & 0x0f) | 0x40;
  bytes[8] = (b8 & 0x3f) | 0x80;
  const h = hex(bytes);
  return (
    h.slice(0, 8) +
    '-' +
    h.slice(8, 12) +
    '-4' +
    h.slice(13, 16) +
    '-' +
    h.slice(17, 20) +
    '-' +
    h.slice(20)
  );
}

function isValidDeviceId(value: unknown): value is string {
  // UUIDv4 (what createRandomUuid generates). Damaged/garbage persisted
  // values fail this and are regenerated.
  const UUID4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  return typeof value === 'string' && UUID4_RE.test(value);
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
  const uuid = opts && opts.uuid ? opts.uuid : createRandomUuid;
  let cached: string | null = storage
    ? readPersistedDeviceId(storage, key)
    : null;

  return {
    get(): string {
      if (cached !== null) {
        return cached;
      }
      const next = uuid();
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
