// Task 13 credential persistence tests. Same pattern as
// torrserverDiscovery.test.ts: in-memory fakes for StorageLike/SecretStore,
// assertions on REAL persisted state (storage dump, secret dump) — never
// mocks of the unit under test. The binding check: the password NEVER lands
// in StorageLike (fake persistence cannot see it).
import { describe, expect, it } from 'vitest';
import {
  TorrServerError,
  type SecretStore,
  type TorrServerSource,
} from '@omp/torrserver';

import type { StorageLike } from './backendAuth';
import {
  findSource,
  getBasicCredentials,
  getTlsFingerprint,
  saveBasicCredentials,
  saveTlsFingerprint,
} from './torrserverCredentials';
import { TORRSERVER_SOURCES_STORAGE_KEY } from './torrserverDiscovery';

const PASSWORD = 'S3cr3t!-do-not-persist';

function createMemoryStorage(): StorageLike & { dump(): Map<string, string> } {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    dump: () => map,
  };
}

function createMemorySecrets(): SecretStore & { dump(): Map<string, string> } {
  const map = new Map<string, string>();
  return {
    put: (ref: string, secret: string) => {
      map.set(ref, secret);
      return Promise.resolve();
    },
    get: (ref: string) => Promise.resolve(map.get(ref)),
    delete: (ref: string) => {
      map.delete(ref);
      return Promise.resolve();
    },
    dump: () => map,
  };
}

function seedSource(
  storage: StorageLike,
  sourceId: string,
  baseUrl: string,
  extra: Partial<TorrServerSource> = {},
): void {
  const record: TorrServerSource = {
    sourceId,
    baseUrl,
    instanceName: 'test-instance',
    discovery: 'manual',
    kind: 'lan',
    lastSeenAt: 1_700_000_000_000,
    ...extra,
  };
  storage.setItem(TORRSERVER_SOURCES_STORAGE_KEY, JSON.stringify([record]));
}

describe('saveBasicCredentials / getBasicCredentials', () => {
  it('stores the password in SecretStore and keeps only user + secretRef in persistence', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecrets();
    seedSource(storage, 'src-1', 'https://192.168.1.50:5665');

    await saveBasicCredentials(secrets, storage, 'src-1', 'admin', PASSWORD);

    // Real persisted state: the record carries user + an opaque ref.
    const record = findSource(storage, 'src-1');
    expect(record?.basicUser).toBe('admin');
    expect(record?.secretRef).toMatch(/^torrserver-source\/src-1\/password\//);
    expect(record?.secretRef).toBeDefined();

    // The password lives ONLY in the secret store.
    expect(secrets.dump().get(record?.secretRef ?? '')).toBe(PASSWORD);

    // Binding check (task 13 step 1): fake persistence cannot see the password.
    for (const value of storage.dump().values()) {
      expect(value).not.toContain(PASSWORD);
      expect(value).not.toContain('S3cr3t');
    }
  });

  it('round-trips credentials and degrades to null for missing parts', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecrets();
    storage.setItem(
      TORRSERVER_SOURCES_STORAGE_KEY,
      JSON.stringify([
        {
          sourceId: 'src-1',
          baseUrl: 'https://192.168.1.50:5665',
          instanceName: 'a',
          discovery: 'manual',
          kind: 'lan',
          lastSeenAt: 1,
        },
        {
          sourceId: 'src-2',
          baseUrl: 'https://192.168.1.51:5665',
          instanceName: 'b',
          discovery: 'manual',
          kind: 'lan',
          lastSeenAt: 1,
        },
      ]),
    );
    await saveBasicCredentials(secrets, storage, 'src-1', 'admin', PASSWORD);

    expect(await getBasicCredentials(secrets, storage, 'src-1')).toEqual({
      user: 'admin',
      password: PASSWORD,
    });
    // Unknown source -> null.
    expect(await getBasicCredentials(secrets, storage, 'src-x')).toBeNull();
    // Source without credentials -> null.
    expect(await getBasicCredentials(secrets, storage, 'src-2')).toBeNull();
    // Lost secret -> null (record keeps secretRef but the store forgot it).
    secrets.dump().clear();
    expect(await getBasicCredentials(secrets, storage, 'src-1')).toBeNull();
  });

  it('replaces the old secret ref and deletes the old secret', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecrets();
    secrets.dump().set('torrserver-source/src-1/password/old', 'old-password');
    seedSource(storage, 'src-1', 'https://192.168.1.50:5665', {
      basicUser: 'old-user',
      secretRef: 'torrserver-source/src-1/password/old',
    });

    await saveBasicCredentials(secrets, storage, 'src-1', 'admin', PASSWORD);

    expect(secrets.dump().has('torrserver-source/src-1/password/old')).toBe(false);
    expect(findSource(storage, 'src-1')?.basicUser).toBe('admin');
  });

  it('rejects credentials for non-loopback http (module policy parity)', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecrets();
    seedSource(storage, 'src-http', 'http://192.168.1.50:8090');

    let thrown: unknown = null;
    try {
      await saveBasicCredentials(secrets, storage, 'src-http', 'admin', PASSWORD);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(TorrServerError);
    expect((thrown as TorrServerError).code).toBe('BAD_REQUEST');
    // Nothing stored: no dangling secret, record untouched.
    expect(secrets.dump().size).toBe(0);
    expect(findSource(storage, 'src-http')?.secretRef).toBeUndefined();
  });

  it('allows loopback http credentials', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecrets();
    seedSource(storage, 'src-local', 'http://127.0.0.1:8090');

    await saveBasicCredentials(secrets, storage, 'src-local', 'admin', PASSWORD);

    expect(await getBasicCredentials(secrets, storage, 'src-local')).toEqual({
      user: 'admin',
      password: PASSWORD,
    });
  });

  it('throws for unknown and corrupt records without crashing', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecrets();

    let thrown = false;
    try {
      await saveBasicCredentials(secrets, storage, 'src-x', 'admin', PASSWORD);
    } catch {
      thrown = true;
    }
    expect(thrown).toBe(true);

    storage.setItem(TORRSERVER_SOURCES_STORAGE_KEY, '{corrupt');
    expect(findSource(storage, 'src-x')).toBeNull();
    thrown = false;
    try {
      await saveBasicCredentials(secrets, storage, 'src-x', 'admin', PASSWORD);
    } catch {
      thrown = true;
    }
    expect(thrown).toBe(true);
  });
});

describe('saveTlsFingerprint / getTlsFingerprint', () => {
  it('round-trips the confirmed fingerprint without touching credentials', () => {
    const storage = createMemoryStorage();
    seedSource(storage, 'src-1', 'https://192.168.1.50:5665');

    expect(getTlsFingerprint(storage, 'src-1')).toBeNull();
    saveTlsFingerprint(storage, 'src-1', 'AA:BB:CC');
    expect(getTlsFingerprint(storage, 'src-1')).toBe('AA:BB:CC');
    // Other fields survive the mutation.
    expect(findSource(storage, 'src-1')?.baseUrl).toBe('https://192.168.1.50:5665');
  });

  it('throws for unknown sources', () => {
    const storage = createMemoryStorage();
    expect(() => saveTlsFingerprint(storage, 'src-x', 'AA:BB:CC')).toThrow();
  });
});