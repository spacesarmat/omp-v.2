import { describe, it, expect } from 'vitest';
import {
  createTorrServerSourcePersistence,
  createMemorySecretStore,
  TORRSERVER_SOURCES_STORAGE_KEY,
} from './torrserverPersistence';
import type { TorrServerSource } from '@omp/torrserver';
import type { StorageLike } from '../settings/settings';

function source(over: Partial<TorrServerSource> = {}): TorrServerSource {
  return {
    sourceId: 'id-1',
    kind: 'lan',
    instanceName: 'TorrServer',
    baseUrl: 'http://192.168.1.5:8090',
    discovery: 'mdns',
    lastSeenAt: 1000,
    ...over,
  };
}

function memoryStorage(): StorageLike & { dump(): Record<string, string> } {
  const map: Record<string, string> = {};
  return {
    getItem: (key) => (key in map ? (map[key] ?? null) : null),
    setItem: (key, value) => {
      map[key] = value;
    },
    dump: () => map,
  };
}

describe('createTorrServerSourcePersistence', () => {
  it('round-trips put/getAll/delete through storage', async () => {
    const storage = memoryStorage();
    const persistence = createTorrServerSourcePersistence({ storage });

    await persistence.put(source());
    await persistence.put(source({ sourceId: 'id-2', baseUrl: 'http://192.168.1.6:8090' }));
    let all = await persistence.getAll();
    expect(all).toHaveLength(2);

    await persistence.delete('id-1');
    all = await persistence.getAll();
    expect(all).toHaveLength(1);
    expect(all[0]?.sourceId).toBe('id-2');

    // Persisted under the versioned key as a JSON array.
    const raw = storage.dump()[TORRSERVER_SOURCES_STORAGE_KEY];
    expect(raw).toBeDefined();
    expect(JSON.parse(raw as string)).toHaveLength(1);
  });

  it('degrades corrupt persisted state to an empty list', async () => {
    const storage = memoryStorage();
    storage.setItem(TORRSERVER_SOURCES_STORAGE_KEY, '{not json');
    const persistence = createTorrServerSourcePersistence({ storage });

    expect(await persistence.getAll()).toEqual([]);
  });

  it('degrades a non-array or wrong-shaped persisted value', async () => {
    const storage = memoryStorage();
    storage.setItem(TORRSERVER_SOURCES_STORAGE_KEY, '{"sourceId": "x"}');
    const persistence = createTorrServerSourcePersistence({ storage });

    expect(await persistence.getAll()).toEqual([]);
  });

  it('works without storage (in-memory only, no throw)', async () => {
    const persistence = createTorrServerSourcePersistence({});

    await persistence.put(source());
    expect(await persistence.getAll()).toHaveLength(1);
    await persistence.delete('id-1');
    expect(await persistence.getAll()).toHaveLength(0);
  });

  it('survives a throwing storage', async () => {
    const throwing: StorageLike = {
      getItem: () => {
        throw new Error('private mode');
      },
      setItem: () => {
        throw new Error('quota');
      },
    };
    const persistence = createTorrServerSourcePersistence({ storage: throwing });

    expect(await persistence.getAll()).toEqual([]);
    await persistence.put(source()); // must not throw
    // Write did not persist, but the in-memory fallback keeps it for the
    // process lifetime (same posture as the no-storage case above).
    expect(await persistence.getAll()).toHaveLength(1);
  });

  it('delete of an unknown id is a no-op', async () => {
    const persistence = createTorrServerSourcePersistence({});
    await persistence.put(source());

    await persistence.delete('nope');
    expect(await persistence.getAll()).toHaveLength(1);
  });

  it('put overwrites an existing sourceId (upsert semantics)', async () => {
    const persistence = createTorrServerSourcePersistence({});
    await persistence.put(source({ version: '3.20' }));
    await persistence.put(source({ version: 'MatriX.152', instanceName: 'Renamed' }));

    const all = await persistence.getAll();
    expect(all).toHaveLength(1);
    expect(all[0]?.version).toBe('MatriX.152');
    expect(all[0]?.instanceName).toBe('Renamed');
  });

  it('drops items with junk lastSeenAt/discovery/kind (review MINOR-4)', async () => {
    const storage = memoryStorage();
    const junk = (over: Record<string, unknown>): Record<string, unknown> => ({
      ...source(),
      ...over,
    });
    storage.setItem(
      TORRSERVER_SOURCES_STORAGE_KEY,
      JSON.stringify([
        junk({ lastSeenAt: 'not-a-number' }),
        junk({ sourceId: 'id-2', discovery: 'bogus' }),
        junk({ sourceId: 'id-3', kind: 'bogus' }),
      ]),
    );
    const persistence = createTorrServerSourcePersistence({ storage });

    expect(await persistence.getAll()).toEqual([]);
  });
});

describe('createMemorySecretStore', () => {
  it('round-trips and deletes secrets', async () => {
    const secrets = createMemorySecretStore();

    await secrets.put('ref-1', 'secret-value');
    expect(await secrets.get('ref-1')).toBe('secret-value');
    await secrets.delete('ref-1');
    expect(await secrets.get('ref-1')).toBeUndefined();
  });
});