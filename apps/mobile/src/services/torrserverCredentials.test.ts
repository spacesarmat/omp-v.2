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

describe('task 16 carries: write-failure handling and serialization', () => {
  it('does not delete the old secret when the record write failed (carry 1)', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecrets();
    secrets.dump().set('torrserver-source/src-1/password/old', 'old-password');
    seedSource(storage, 'src-1', 'https://192.168.1.50:5665', {
      basicUser: 'old-user',
      secretRef: 'torrserver-source/src-1/password/old',
    });
    // Storage write throws (quota / serialization failure): the stored record
    // still points at the old ref, so the old secret must stay resolvable.
    storage.setItem = () => {
      throw new Error('quota exceeded');
    };

    await saveBasicCredentials(secrets, storage, 'src-1', 'admin', PASSWORD);

    expect(secrets.dump().has('torrserver-source/src-1/password/old')).toBe(true);
    expect(secrets.dump().get('torrserver-source/src-1/password/old')).toBe(
      'old-password',
    );
    // The old record is untouched; the credentials round-trip stays intact.
    expect(findSource(storage, 'src-1')?.secretRef).toBe(
      'torrserver-source/src-1/password/old',
    );
    expect(await getBasicCredentials(secrets, storage, 'src-1')).toEqual({
      user: 'old-user',
      password: 'old-password',
    });
  });

  it('serializes concurrent saves so no secret is orphaned by an interleaved write (carry 2)', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecrets();
    // seedSource overwrites the whole array, so both records go in one write.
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
          lastSeenAt: 2,
        },
      ]),
    );

    // Two saves on DIFFERENT sources launched together. Without serialization
    // both read the same sources snapshot, so the second write would clobber
    // the first record (lost update) and leak the first secret ref.
    const first = saveBasicCredentials(secrets, storage, 'src-1', 'admin-1', 'pw-1');
    const second = saveBasicCredentials(secrets, storage, 'src-2', 'admin-2', 'pw-2');
    await Promise.all([first, second]);

    const rec1 = findSource(storage, 'src-1');
    const rec2 = findSource(storage, 'src-2');
    expect(rec1?.basicUser).toBe('admin-1');
    expect(rec2?.basicUser).toBe('admin-2');
    expect(await getBasicCredentials(secrets, storage, 'src-1')).toEqual({
      user: 'admin-1',
      password: 'pw-1',
    });
    expect(await getBasicCredentials(secrets, storage, 'src-2')).toEqual({
      user: 'admin-2',
      password: 'pw-2',
    });
    // No orphaned secrets: every stored ref is referenced by a record.
    const refs = new Set(
      [rec1?.secretRef, rec2?.secretRef].filter(
        (ref): ref is string => ref !== undefined,
      ),
    );
    for (const ref of secrets.dump().keys()) {
      expect(refs.has(ref)).toBe(true);
    }
  });

  it('a failed save does not poison the chain: the next save still succeeds (carry 2)', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecrets();
    seedSource(storage, 'src-1', 'http://192.168.1.50:8090'); // policy-rejected

    await expect(
      saveBasicCredentials(secrets, storage, 'src-1', 'admin', PASSWORD),
    ).rejects.toThrow();

    // Fix the source, retry: the chain must be usable after a rejected run.
    seedSource(storage, 'src-1', 'https://192.168.1.50:5665');
    await saveBasicCredentials(secrets, storage, 'src-1', 'admin', PASSWORD);
    expect(await getBasicCredentials(secrets, storage, 'src-1')).toEqual({
      user: 'admin',
      password: PASSWORD,
    });
  });

  // CodeRabbit PR #85 follow-up (thread 5058870574): a concurrent writer that
  // changes the reference during the put await must not leave its newer secret
  // orphaned - the outgoing ref is read from the FRESH record at update time.
  it('reads the outgoing secret ref at update time, not before the put await (PR #85 follow-up)', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecrets();
    secrets.dump().set('torrserver-source/src-1/password/old', 'old-password');
    seedSource(storage, 'src-1', 'https://192.168.1.50:5665', {
      basicUser: 'old-user',
      secretRef: 'torrserver-source/src-1/password/old',
    });

    // Hold the credential persist open until the test releases it.
    // Array-of-resolvers: TS control-flow keeps closure-assigned holders
    // narrowed to null; indexed access stays honestly optional.
    const putReleases: Array<() => void> = [];
    const realPut = secrets.put.bind(secrets);
    secrets.put = (ref: string, secret: string) => {
      realPut(ref, secret);
      return new Promise<void>((resolve) => {
        putReleases.push(resolve);
      });
    };

    const save = saveBasicCredentials(secrets, storage, 'src-1', 'admin', PASSWORD);
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    expect(putReleases.length).toBe(1);

    // A concurrent writer (outside this module's chain) swaps the record's
    // reference mid-await and stores its own secret.
    const concurrentRef = 'torrserver-source/src-1/password/concurrent';
    secrets.dump().set(concurrentRef, 'concurrent-password');
    seedSource(storage, 'src-1', 'https://192.168.1.50:5665', {
      basicUser: 'conc-user',
      secretRef: concurrentRef,
    });

    putReleases[0]?.();
    await save;

    // The record points at this save's fresh ref; the ref the record held at
    // update time (the concurrent one) is cleaned up instead of orphaned.
    const rec = findSource(storage, 'src-1');
    expect(rec?.basicUser).toBe('admin');
    expect(rec?.secretRef).not.toBe('torrserver-source/src-1/password/old');
    expect(secrets.dump().has(concurrentRef)).toBe(false);
  });

  // CodeRabbit PR #85: the secrets.put await gap must not resurrect a source
  // removed mid-save (a cross-module write landing between read and write).
  it('a source removed mid-save is not resurrected and the fresh secret is dropped (PR #85)', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecrets();
    seedSource(storage, 'src-1', 'https://192.168.1.50:5665');

    // Hold the credential persist open until the test releases it.
    // Array-of-resolvers: TS control-flow keeps closure-assigned holders
    // narrowed to null; indexed access stays honestly optional.
    const putReleases: Array<() => void> = [];
    const realPut = secrets.put.bind(secrets);
    secrets.put = (ref: string, secret: string) => {
      realPut(ref, secret);
      return new Promise<void>((resolve) => {
        putReleases.push(resolve);
      });
    };

    const save = saveBasicCredentials(secrets, storage, 'src-1', 'admin', PASSWORD);
    // Flush microtasks so the save reaches the held secrets.put.
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    expect(putReleases.length).toBe(1);

    // A cross-module removal lands while the save is mid-flight.
    storage.setItem(TORRSERVER_SOURCES_STORAGE_KEY, JSON.stringify([]));

    putReleases[0]?.();
    await save;

    // The record stays removed; the fresh secret is dropped (no orphan);
    // the stale write never resurrects the source.
    expect(findSource(storage, 'src-1')).toBeNull();
    expect(secrets.dump().size).toBe(0);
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