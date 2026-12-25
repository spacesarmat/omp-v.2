// Device ID store (app-wiring spec Task 3; slice 2: UUIDv7). Persistent
// device id generated once per installation under omp.device.v1.
//
// Device id = UUIDv7 via @omp/userdata's createUuid7 (BigInt-free since
// WP1). The server accepts any non-empty string (verified
// backend/internal/userdata/devices.go:262); 409 only on deviceId collision
// between accounts. Chromium 53 baseline: bare crypto.getRandomValues is
// available, globalThis/crypto.randomUUID are NOT (Chrome 71+), so the
// CSPRNG source is injected explicitly (./csprng). Existing installations
// keep v4 ids: the validator accepts version nibble 4 and 7.

import { createUuid7 } from '@omp/userdata';
import type { StorageLike } from '../settings/settings';
import { appRandomSource } from './csprng';

export const DEVICE_ID_STORAGE_KEY = 'omp.device.v1';

export interface DeviceIdStore {
  get(): string;
  // Adopt an externally assigned id (CodeRabbit PR #79: QR pairing hands
  // the TV a server-assigned devices.id; sync must run under the SAME
  // approved identity). Invalid values are ignored; a valid adoption
  // persists like a fresh generation.
  set(value: string): void;
}

export interface CreateDeviceIdStoreOptions {
  storage?: StorageLike;
  key?: string;
  uuid?: () => string;
}

// Lazy fail-closed: createUuid7 is constructed per call, so the CSPRNG check
// runs on the first get() that needs a fresh id, not at store creation.
const defaultUuid = (): string => createUuid7({ randomSource: appRandomSource })();

function isValidDeviceId(value: unknown): value is string {
  // UUIDv4 (existing installations) or UUIDv7 (new default). Damaged/garbage
  // persisted values fail this and are regenerated.
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  return typeof value === 'string' && UUID_RE.test(value);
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
  const uuid = opts && opts.uuid ? opts.uuid : defaultUuid;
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
    set(value: string): void {
      if (!isValidDeviceId(value)) {
        return;
      }
      cached = value;
      if (storage) {
        try {
          storage.setItem(key, value);
        } catch (error) {
          void error;
        }
      }
    },
  };
}
