import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { UserDataError } from './errors.js';
import {
  familyContinueWatching,
  familyHistory,
  familyWatchlist,
} from './family.js';
import { linkTorrent, unlinkTorrent } from './mediaLinks.js';
import {
  createProfile,
  deleteProfile,
  ensureFirstProfile,
  renameProfile,
  setActiveProfile,
  setFamilyVisible,
} from './profiles.js';
import {
  getReconciliationContext,
  resolveReconciliation,
} from './reconcile.js';
import { USER_DATA_STORES } from './schema.js';
import {
  bindStoreStorage,
  storageOf,
} from './storage/context.js';
import type {
  StorageDatabase,
  StorageTransaction,
  StorageTransactionMode,
} from './storage/types.js';
import { UserDataStore } from './store.js';
import { removeTorrent, upsertTorrent } from './torrents.js';
import type { UserDataDatabase } from './database.js';

const HEX = 'a'.repeat(40);
const MOVIE = { mediaType: 'movie' as const, tmdbId: 550, season: 0, episode: 0 };

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('aborted'));
    tx.onerror = () => reject(tx.error ?? new Error('error'));
  });
}

async function readAllFromDb<T>(db: UserDataDatabase, name: string): Promise<T[]> {
  const tx = db.db.transaction(name, 'readonly');
  const rows = await new Promise<T[]>((resolve, reject) => {
    const request = tx.objectStore(name).getAll();
    request.onsuccess = () => resolve(request.result as T[]);
    request.onerror = () => reject(request.error);
  });
  await txDone(tx);
  return rows;
}

function delayRead(
  storage: StorageDatabase,
  readNumber = 1,
): {
  wrapped: StorageDatabase;
  readDone: Promise<void>;
  release: () => void;
} {
  let resolveReadDone!: () => void;
  let resolveGate!: () => void;
  const readDone = new Promise<void>((resolve) => {
    resolveReadDone = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    resolveGate = resolve;
  });
  let readsStarted = 0;
  const wrapped: StorageDatabase = {
    accountId: storage.accountId,
    version: storage.version,
    close: () => storage.close(),
    async transaction<T>(
      stores: string | readonly string[],
      mode: StorageTransactionMode,
      work: (tx: StorageTransaction) => Promise<T> | T,
    ): Promise<T> {
      if (mode === 'readonly') {
        readsStarted += 1;
        if (readsStarted === readNumber) {
          const result = await storage.transaction(stores, mode, work);
          resolveReadDone();
          await gate;
          return result;
        }
      }
      return storage.transaction(stores, mode, work);
    },
  };
  return { wrapped, readDone, release: resolveGate };
}

interface RebindContext {
  profileId: string;
}

interface RebindScenario {
  name: string;
  /** Readonly transaction number after which the store is re-bound (1-based). */
  delayRead?: number;
  seed?: (store: UserDataStore) => Promise<RebindContext>;
  run: (store: UserDataStore, context: RebindContext) => Promise<unknown>;
}

const EMPTY_CONTEXT: RebindContext = { profileId: '' };

const seedProfile = async (store: UserDataStore): Promise<RebindContext> => {
  const profile = await createProfile(store, { kind: 'adult', name: 'Profile' });
  return { profileId: profile.profileId };
};

const seedFamilyProgress = async (
  store: UserDataStore,
): Promise<RebindContext> => {
  const context = await seedProfile(store);
  await store.putProgress({
    profileId: context.profileId,
    mediaType: 'movie',
    tmdbId: 550,
    season: 0,
    episode: 0,
    positionMs: 100_000,
    durationMs: 1_000_000,
    completed: false,
    updatedAt: 1,
  });
  return context;
};

const seedPendingReconciliation = async (
  store: UserDataStore,
): Promise<RebindContext> => {
  const context = await seedProfile(store);
  await store.setPendingReconciliation({
    opId: 'op-1',
    localProfileId: context.profileId,
    localName: 'profile',
    rejectedAt: 1,
  });
  return context;
};

const scenarios: RebindScenario[] = [
  {
    name: 'linkTorrent',
    run: (store) => linkTorrent(store, { infohash: HEX, media: MOVIE }),
  },
  {
    name: 'unlinkTorrent',
    seed: async (store) => {
      await linkTorrent(store, { infohash: HEX, media: MOVIE });
      return EMPTY_CONTEXT;
    },
    run: (store) => unlinkTorrent(store, { infohash: HEX, media: MOVIE }),
  },
  {
    name: 'createProfileInternal',
    run: (store) => createProfile(store, { kind: 'adult', name: 'New profile' }),
  },
  {
    name: 'renameProfile',
    seed: seedProfile,
    run: (store, context) =>
      renameProfile(store, context.profileId, 'Renamed profile'),
  },
  {
    name: 'renameProfile (rebind after final read)',
    delayRead: 2,
    seed: seedProfile,
    run: (store, context) =>
      renameProfile(store, context.profileId, 'Renamed profile'),
  },
  {
    name: 'deleteProfile',
    seed: seedProfile,
    run: (store, context) => deleteProfile(store, context.profileId),
  },
  {
    name: 'setFamilyVisible',
    seed: seedProfile,
    run: (store, context) => setFamilyVisible(store, context.profileId, false),
  },
  {
    name: 'setActiveProfile',
    seed: seedProfile,
    run: (store, context) => setActiveProfile(store, context.profileId),
  },
  {
    name: 'upsertTorrent',
    run: (store) =>
      upsertTorrent(store, {
        infohash: HEX,
        title: 'Torrent',
        sizeBytes: 100,
        media: MOVIE,
      }),
  },
  {
    name: 'removeTorrent',
    seed: async (store) => {
      await upsertTorrent(store, {
        infohash: HEX,
        title: 'Torrent',
        sizeBytes: 100,
      });
      return EMPTY_CONTEXT;
    },
    run: (store) => removeTorrent(store, HEX),
  },
  {
    name: 'removeTorrent (rebind after final read)',
    delayRead: 2,
    seed: async (store) => {
      await upsertTorrent(store, {
        infohash: HEX,
        title: 'Torrent',
        sizeBytes: 100,
      });
      return EMPTY_CONTEXT;
    },
    run: (store) => removeTorrent(store, HEX),
  },
  {
    name: 'ensureFirstProfile',
    run: (store) => ensureFirstProfile(store),
  },
  {
    name: 'familyContinueWatching',
    seed: seedFamilyProgress,
    run: (store) => familyContinueWatching(store),
  },
  {
    name: 'familyHistory',
    seed: seedProfile,
    run: (store) => familyHistory(store, 0, 10),
  },
  {
    name: 'familyWatchlist',
    seed: seedProfile,
    run: (store) => familyWatchlist(store),
  },
  {
    name: 'getReconciliationContext',
    seed: seedPendingReconciliation,
    run: (store) => getReconciliationContext(store),
  },
  {
    name: 'resolveReconciliation',
    seed: seedPendingReconciliation,
    run: (store) =>
      resolveReconciliation(store, { kind: 'rename', newName: 'Renamed' }),
  },
];

describe('domain operations stay bound to their initial account', () => {
  for (const scenario of scenarios) {
    const readNumber = scenario.delayRead ?? 1;
    it(`${scenario.name} does not modify a newly selected account when read ${String(readNumber)} is pending`, async () => {
      const factory = new IDBFactory();
      const store = new UserDataStore({ factory });
      try {
        await store.init('acc-a');
        const context =
          scenario.seed === undefined
            ? EMPTY_CONTEXT
            : await scenario.seed(store);

        const delayed = delayRead(storageOf(store), readNumber);
        bindStoreStorage(store, delayed.wrapped);
        const pending = scenario.run(store, context);
        await delayed.readDone;
        await store.init('acc-b');
        delayed.release();

        const outcome = await pending.then(
          (value) => ({ status: 'fulfilled' as const, value }),
          (error: unknown) => ({ status: 'rejected' as const, error }),
        );
        expect(outcome.status).toBe('rejected');
        if (outcome.status === 'rejected') {
          expect(outcome.error).toBeInstanceOf(UserDataError);
          expect((outcome.error as UserDataError).code).toBe('INVALID_INPUT');
        }

        const bDb = store.database;
        for (const spec of USER_DATA_STORES) {
          expect(
            await readAllFromDb(bDb, spec.name),
            `acc-b store ${spec.name}`,
          ).toEqual([]);
        }
      } finally {
        store.close();
      }
    });
  }
});
