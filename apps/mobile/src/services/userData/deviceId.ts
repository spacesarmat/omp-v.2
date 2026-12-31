// Install-scoped device id for mobile userdata (ADR-030 D3.1).
// Stored in the platform SecretStore under omp.device.v1 (baseUrl and tokens
// stay in their own refs); generated as UUIDv7 from the injected CSPRNG
// source, fail-closed when the source throws. Existing v4/v7 UUIDs are
// accepted; damaged values are regenerated.

import type { SecretStore } from '@omp/torrserver';
import { createUuid7, type UuidRandomSource } from '@omp/userdata';

export const DEVICE_ID_SECRET_REF = 'omp.device.v1';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export interface DeviceIdStore {
  /** Returns the persistent install device id (generates + persists once). */
  get(): Promise<string>;
}

function isValidDeviceId(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

export function createDeviceIdStore(options: {
  secrets: SecretStore;
  randomSource: UuidRandomSource;
}): DeviceIdStore {
  const { secrets, randomSource } = options;
  const nextUuid7 = createUuid7({ randomSource });
  let cached: string | undefined;

  return {
    async get(): Promise<string> {
      if (cached !== undefined) return cached;
      let stored: string | undefined;
      try {
        stored = await secrets.get(DEVICE_ID_SECRET_REF);
      } catch {
        stored = undefined; // unreadable slot: regenerate below (fail-closed on CSPRNG)
      }
      if (isValidDeviceId(stored)) {
        cached = stored;
        return stored;
      }
      const fresh = nextUuid7();
      if (!isValidDeviceId(fresh)) {
        throw new Error('userData: UUIDv7 generator returned an invalid id');
      }
      await secrets.put(DEVICE_ID_SECRET_REF, fresh);
      cached = fresh;
      return fresh;
    },
  };
}
