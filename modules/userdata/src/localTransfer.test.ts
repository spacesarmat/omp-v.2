import { describe, expect, it } from 'vitest';
import {
  importLocalHistory,
  importLocalHistoryForAccount,
} from './localHistory.js';
import {
  LOCAL_TRANSFER_ACCOUNT_META_KEY,
  LOCAL_TRANSFERRED_TO_ACCOUNT_META_KEY,
  readLocalTransferAccountId,
  readLocalTransferAccountMarker,
  readLocalTransferSnapshot,
  transferLocalContainerToAccount,
} from './localTransfer.js';
import { storageOf } from './storage/context.js';
import { SqliteStorageBackend } from './storage/sqliteBackend.js';
import { FakeSqliteDriver } from './storage/fakeSqliteDriver.testutil.js';
import { UserDataStore } from './store.js';
import {
  EXPORT_FORMAT,
  FAMILY_PROFILE_ID,
  progressKey,
  type ExportBundle,
  type HistoryEvent,
  type MediaMeta,
  type Profile,
  type Progress,
  type WatchlistItem,
} from './types.js';

async function readRows<T>(store: UserDataStore, name: string): Promise<T[]> {
  return storageOf(store).transaction(name, 'readonly', (tx) => tx.getAll<T>(name));
}

function createStore(
  driver: FakeSqliteDriver,
  accountId: string,
  now = 1000,
): { store: UserDataStore; open: () => Promise<UserDataStore> } {
  const backend = new SqliteStorageBackend({ driver });
  let idCounter = 0;
  const randomId = (): string => {
    idCounter += 1;
    return `00000000-0000-4000-8000-${String(idCounter).padStart(12, '0')}`;
  };
  const uuidProvider = (): string => {
    idCounter += 1;
    return `01900000-0000-7000-8000-${String(idCounter).padStart(12, '0')}`;
  };
  const open = async (): Promise<UserDataStore> => {
    const store = new UserDataStore({
      storageBackend: backend,
      randomId,
      uuidProvider,
      now: () => now,
    });
    await store.init(accountId);
    return store;
  };
  return { store: null as unknown as UserDataStore, open };
}

async function seedLocal(
  driver: FakeSqliteDriver,
  records = [
    {
      mediaType: 'movie' as const,
      tmdbId: 550,
      title: 'Film',
      poster: '/film.jpg',
      year: '1999',
      rating: '8.4',
      watchedAt: 2000,
    },
    {
      mediaType: 'tv' as const,
      tmdbId: 1399,
      title: 'Show',
      poster: '/show.jpg',
      year: '2011',
      rating: '9.2',
      watchedAt: 1000,
    },
  ],
): Promise<UserDataStore> {
  const local = await createStore(driver, 'local', 5000).open();
  await importLocalHistory(local, { records, deviceName: 'Pixel', now: 5000 });
  return local;
}

function bundle(stores: Record<string, readonly unknown[]>): ExportBundle {
  return {
    format: EXPORT_FORMAT,
    schemaVersion: 2,
    exportedAt: 1,
    stores,
  };
}

async function seedAccount(
  driver: FakeSqliteDriver,
  profile: Partial<Profile> = {},
  stores: Record<string, readonly unknown[]> = {},
): Promise<UserDataStore> {
  const account = await createStore(driver, 'acc1', 9000).open();
  const target: Profile = {
    profileId: '01900000-0000-7000-8000-0000000000aa',
    kind: 'adult',
    name: 'Target',
    familyVisible: true,
    dataEpoch: 'E1',
    deleted: false,
    createdAt: 1,
    updatedAt: 1,
    ...profile,
  };
  await account.importAll(bundle({ profiles: [target], ...stores }));
  return account;
}

describe('localTransfer', () => {
  it('copies local history, zero markers, watchlist and mediaMeta with epoch-stamped add ops', async () => {
    const driver = new FakeSqliteDriver();
    const local = await seedLocal(driver);
    const localBundle = await local.exportAll();
    const localHistory = localBundle.stores['history'] as HistoryEvent[];
    const account = await seedAccount(driver);
    const targetId = '01900000-0000-7000-8000-0000000000aa';

    const result = await transferLocalContainerToAccount({
      localStore: local,
      accountStore: account,
      accountId: 'acc1',
      targetProfileId: targetId,
      now: 12_000,
    });

    expect(result.status).toBe('transferred');
    if (result.status !== 'transferred') return;
    expect(result.already).toBe(false);
    expect(result.counts).toEqual({
      history: 2,
      progress: 2,
      watchlist: 2,
      mediaMeta: 2,
      outbox: 6,
    });
    expect(result.marker).toMatchObject({
      version: 1,
      accountId: 'acc1',
      targetProfileId: targetId,
      transferredAt: 12_000,
    });

    const accountBundle = await account.exportAll();
    const history = accountBundle.stores['history'] as HistoryEvent[];
    const progress = accountBundle.stores['progress'] as Progress[];
    const watchlist = accountBundle.stores['watchlist'] as WatchlistItem[];
    const meta = await readRows<MediaMeta>(account, 'mediaMeta');
    const ops = await account.pendingOps(20);
    expect(history).toHaveLength(2);
    expect(history.map((row) => row.eventId).sort()).toEqual(
      localHistory.map((row) => row.eventId).sort(),
    );
    for (const row of history) {
      expect(row.profileId).toBe(targetId);
      expect(row.dataEpoch).toBe('E1');
      expect(row.deleted).toBe(false);
      expect(row.season).toBe(0);
      expect(row.episode).toBe(0);
    }
    expect(progress).toHaveLength(2);
    for (const row of progress) {
      expect(row.profileId).toBe(targetId);
      expect(row.positionMs).toBe(0);
      expect(row.durationMs).toBe(0);
      expect(row.completed).toBe(false);
      expect(row.deleted).toBe(false);
      expect(row.dataEpoch).toBe('E1');
    }
    expect(watchlist).toHaveLength(2);
    for (const row of watchlist) {
      expect(row.profileId).toBe(targetId);
      expect(row.status).toBe('watching');
      expect(row.deleted).toBe(false);
    }
    expect(meta).toHaveLength(2);

    expect(ops).toHaveLength(6);
    expect(new Set(ops.map((op) => op.opId)).size).toBe(6);
    for (const op of ops) {
      expect(op.intent).toBe('add');
      expect(op.createdAt).toBe(12_000);
      expect(op.queueOrder).toBeGreaterThan(0);
    }
    const historyOps = ops.filter((op) => op.entity === 'history');
    const progressOps = ops.filter((op) => op.entity === 'progress');
    const watchlistOps = ops.filter((op) => op.entity === 'watchlist');
    expect(historyOps).toHaveLength(2);
    expect(progressOps).toHaveLength(2);
    expect(watchlistOps).toHaveLength(2);
    for (const op of [...historyOps, ...progressOps]) {
      expect(op.profileDataEpoch).toBe('E1');
    }
    for (const op of watchlistOps) {
      expect(op.profileDataEpoch).toBeUndefined();
      expect(op.entityKey).toBe(
        JSON.stringify([
          targetId,
          op.fields['mediaType'],
          op.fields['tmdbId'],
        ]),
      );
    }
    for (const op of progressOps) {
      expect(op.entityKey).toBe(
        progressKey(op.fields as unknown as Progress),
      );
    }

    expect(await readLocalTransferAccountMarker(account)).toEqual(result.marker);
    expect(await readLocalTransferAccountId(local)).toBe('acc1');
    expect(await local.countOutbox()).toBe(0);

    const repeat = await transferLocalContainerToAccount({
      localStore: local,
      accountStore: account,
      accountId: 'acc1',
      targetProfileId: targetId,
      now: 13_000,
    });
    expect(repeat.status).toBe('transferred');
    if (repeat.status !== 'transferred') return;
    expect(repeat.already).toBe(true);
    expect(repeat.counts).toEqual(result.counts);
    expect(await account.pendingOps(20)).toHaveLength(6);
    expect((await account.exportAll()).stores['history']).toHaveLength(2);
  });

  it('does not overwrite existing progress or watchlist and skips duplicate history eventIds', async () => {
    const driver = new FakeSqliteDriver();
    const local = await seedLocal(driver);
    const localBundle = await local.exportAll();
    const localHistory = localBundle.stores['history'] as HistoryEvent[];
    const movieEvent = localHistory.find((row) => row.mediaType === 'movie')!;
    const tvEvent = localHistory.find((row) => row.mediaType === 'tv')!;
    const targetId = '01900000-0000-7000-8000-0000000000aa';
    const account = await seedAccount(
      driver,
      {},
      {
        history: [
          {
            ...movieEvent,
            profileId: targetId,
            dataEpoch: 'E1',
            deviceName: 'Old device',
          },
        ],
        progress: [
          {
            profileId: targetId,
            mediaType: 'movie',
            tmdbId: 550,
            season: 0,
            episode: 0,
            positionMs: 600_000,
            durationMs: 5_400_000,
            completed: false,
            updatedAt: 777,
            deleted: false,
          },
          {
            profileId: targetId,
            mediaType: 'tv',
            tmdbId: 1399,
            season: 0,
            episode: 0,
            positionMs: 0,
            durationMs: 0,
            completed: false,
            updatedAt: 888,
            deleted: true,
          },
        ],
        watchlist: [
          {
            profileId: targetId,
            mediaType: 'movie',
            tmdbId: 550,
            addedAt: 100,
            status: 'watched',
            updatedAt: 200,
            deleted: false,
          },
          {
            profileId: targetId,
            mediaType: 'tv',
            tmdbId: 1399,
            addedAt: 100,
            status: 'added',
            updatedAt: 100,
            deleted: true,
          },
        ],
      },
    );

    const result = await transferLocalContainerToAccount({
      localStore: local,
      accountStore: account,
      accountId: 'acc1',
      targetProfileId: targetId,
      now: 12_000,
    });
    expect(result.status).toBe('transferred');
    if (result.status !== 'transferred') return;
    expect(result.counts).toEqual({
      history: 1,
      progress: 0,
      watchlist: 0,
      mediaMeta: 2,
      outbox: 1,
    });

    const accountBundle = await account.exportAll();
    const history = accountBundle.stores['history'] as HistoryEvent[];
    expect(history).toHaveLength(2);
    expect(history.find((row) => row.eventId === movieEvent.eventId)?.deviceName).toBe(
      'Old device',
    );
    const copied = history.find((row) => row.eventId === tvEvent.eventId)!;
    expect(copied.profileId).toBe(targetId);
    expect(copied.dataEpoch).toBe('E1');

    const progress = accountBundle.stores['progress'] as Progress[];
    const movieProgress = progress.find(
      (row) => row.profileId === targetId && row.tmdbId === 550,
    )!;
    expect(movieProgress).toMatchObject({
      positionMs: 600_000,
      durationMs: 5_400_000,
      updatedAt: 777,
      deleted: false,
    });
    const tvProgress = progress.find(
      (row) => row.profileId === targetId && row.tmdbId === 1399,
    )!;
    expect(tvProgress.deleted).toBe(true);
    expect(tvProgress.updatedAt).toBe(888);

    const watchlist = accountBundle.stores['watchlist'] as WatchlistItem[];
    const movieWatch = watchlist.find(
      (row) => row.profileId === targetId && row.tmdbId === 550,
    )!;
    expect(movieWatch).toMatchObject({ status: 'watched', updatedAt: 200 });
    const tvWatch = watchlist.find(
      (row) => row.profileId === targetId && row.tmdbId === 1399,
    )!;
    expect(tvWatch.deleted).toBe(true);

    const ops = await account.pendingOps(20);
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({
      entity: 'history',
      entityKey: tvEvent.eventId,
      intent: 'add',
      profileDataEpoch: 'E1',
    });
  });

  it('allows different history events of the same material when only one eventId exists', async () => {
    const driver = new FakeSqliteDriver();
    const local = await seedLocal(driver, [
      {
        mediaType: 'movie',
        tmdbId: 550,
        title: 'Film old',
        poster: null,
        year: '1999',
        rating: '8.4',
        watchedAt: 1000,
      },
      {
        mediaType: 'movie',
        tmdbId: 550,
        title: 'Film new',
        poster: null,
        year: '1999',
        rating: '8.4',
        watchedAt: 2000,
      },
    ]);
    const localHistory = (await local.exportAll()).stores[
      'history'
    ] as HistoryEvent[];
    const targetId = '01900000-0000-7000-8000-0000000000aa';
    const account = await seedAccount(
      driver,
      {},
      {
        history: [
          {
            ...localHistory[0]!,
            profileId: targetId,
            dataEpoch: 'E1',
          },
        ],
      },
    );
    const result = await transferLocalContainerToAccount({
      localStore: local,
      accountStore: account,
      accountId: 'acc1',
      targetProfileId: targetId,
      now: 12_000,
    });
    expect(result.status).toBe('transferred');
    if (result.status !== 'transferred') return;
    expect(result.counts.history).toBe(1);
    const history = (await account.exportAll()).stores[
      'history'
    ] as HistoryEvent[];
    expect(history).toHaveLength(2);
    expect(history.every((row) => row.tmdbId === 550)).toBe(true);
  });

  it('omits profileDataEpoch and row epochs when the target profile is not confirmed', async () => {
    const driver = new FakeSqliteDriver();
    const local = await seedLocal(driver);
    const account = await seedAccount(driver, { dataEpoch: undefined });
    const targetId = '01900000-0000-7000-8000-0000000000aa';
    const result = await transferLocalContainerToAccount({
      localStore: local,
      accountStore: account,
      accountId: 'acc1',
      targetProfileId: targetId,
    });
    expect(result.status).toBe('transferred');
    const accountBundle = await account.exportAll();
    for (const row of accountBundle.stores['history'] as HistoryEvent[]) {
      expect(row.dataEpoch).toBeUndefined();
    }
    for (const row of accountBundle.stores['progress'] as Progress[]) {
      expect(row.dataEpoch).toBeUndefined();
    }
    for (const op of await account.pendingOps(20)) {
      if (op.entity === 'history' || op.entity === 'progress') {
        expect(op.profileDataEpoch).toBeUndefined();
      }
    }
  });

  it('blocks a transfer into a second account after the local marker is set', async () => {
    const driver = new FakeSqliteDriver();
    const local = await seedLocal(driver);
    const account = await seedAccount(driver);
    const targetId = '01900000-0000-7000-8000-0000000000aa';
    await transferLocalContainerToAccount({
      localStore: local,
      accountStore: account,
      accountId: 'acc1',
      targetProfileId: targetId,
    });

    const second = await createStore(driver, 'acc2').open();
    const secondTarget: Profile = {
      profileId: '01900000-0000-7000-8000-0000000000bb',
      kind: 'adult',
      name: 'Second',
      familyVisible: true,
      dataEpoch: 'E2',
      deleted: false,
      createdAt: 1,
    };
    await second.importAll(bundle({ profiles: [secondTarget] }));
    const result = await transferLocalContainerToAccount({
      localStore: local,
      accountStore: second,
      accountId: 'acc2',
      targetProfileId: secondTarget.profileId,
    });
    expect(result).toEqual({
      status: 'blocked',
      reason: 'transferred-to-other-account',
      accountId: 'acc1',
    });
    expect(await readLocalTransferAccountMarker(second)).toBeUndefined();
    expect((await second.exportAll()).stores['history']).toEqual([]);
    expect(await second.countOutbox()).toBe(0);
    expect(await readLocalTransferAccountId(local)).toBe('acc1');
  });

  it('rolls back the whole account transaction and keeps the local marker absent on failure', async () => {
    let failed = false;
    const driver = new FakeSqliteDriver({
      failExecute: (sql, params) => {
        if (
          !failed &&
          sql.includes('INSERT') &&
          params.includes(LOCAL_TRANSFER_ACCOUNT_META_KEY)
        ) {
          failed = true;
          return new Error('injected marker failure');
        }
        return undefined;
      },
    });
    const local = await seedLocal(driver);
    const account = await seedAccount(driver);
    const targetId = '01900000-0000-7000-8000-0000000000aa';
    await expect(
      transferLocalContainerToAccount({
        localStore: local,
        accountStore: account,
        accountId: 'acc1',
        targetProfileId: targetId,
      }),
    ).rejects.toThrow();
    expect(failed).toBe(true);
    expect(await account.countOutbox()).toBe(0);
    expect(await readLocalTransferAccountMarker(account)).toBeUndefined();
    expect(await readLocalTransferAccountId(local)).toBeUndefined();
    const accountBundle = await account.exportAll();
    expect(accountBundle.stores['history']).toEqual([]);
    expect(accountBundle.stores['progress']).toEqual([]);
    expect(accountBundle.stores['watchlist']).toEqual([]);
    expect(await readRows<MediaMeta>(account, 'mediaMeta')).toEqual([]);

    // The same transfer succeeds after the fault clears.
    const retry = await transferLocalContainerToAccount({
      localStore: local,
      accountStore: account,
      accountId: 'acc1',
      targetProfileId: targetId,
    });
    expect(retry.status).toBe('transferred');
    if (retry.status !== 'transferred') return;
    expect(retry.already).toBe(false);
    expect(retry.counts.history).toBe(2);
  });

  it('reads only live local rows in the transfer snapshot', async () => {
    const driver = new FakeSqliteDriver();
    const local = await seedLocal(driver);
    const before = await readLocalTransferSnapshot(local);
    expect(before?.history).toHaveLength(2);
    expect(before?.progress).toHaveLength(2);
    expect(before?.watchlist).toHaveLength(2);
    expect(before?.localProfileId).toBeTruthy();
    expect(before?.localContainerId).toBeTruthy();
    await local.clearHistory(before!.localProfileId);
    const after = await readLocalTransferSnapshot(local);
    expect(after?.history).toEqual([]);
    expect(after?.progress).toEqual([]);
    expect(after?.watchlist).toHaveLength(2);
  });

  it('accepts an account marker left by a previous commit and repairs the local marker without duplicates', async () => {
    const driver = new FakeSqliteDriver();
    const local = await seedLocal(driver);
    const account = await seedAccount(driver);
    const targetId = '01900000-0000-7000-8000-0000000000aa';
    const first = await transferLocalContainerToAccount({
      localStore: local,
      accountStore: account,
      accountId: 'acc1',
      targetProfileId: targetId,
    });
    expect(first.status).toBe('transferred');
    const accountMarker = await readLocalTransferAccountMarker(account);
    expect(accountMarker).toBeDefined();
    // Simulate a crash between the account commit and the local marker write.
    await storageOf(local).transaction('meta', 'readwrite', (tx) =>
      tx.delete('meta', LOCAL_TRANSFERRED_TO_ACCOUNT_META_KEY),
    );
    expect(await readLocalTransferAccountId(local)).toBeUndefined();

    const repeat = await transferLocalContainerToAccount({
      localStore: local,
      accountStore: account,
      accountId: 'acc1',
      targetProfileId: 'bad-target-is-ignored-on-already',
      now: 22_000,
    });
    expect(repeat.status).toBe('transferred');
    if (repeat.status !== 'transferred') return;
    expect(repeat.already).toBe(true);
    expect(repeat.marker).toEqual(accountMarker);
    expect(await readLocalTransferAccountId(local)).toBe('acc1');
    expect(await account.pendingOps(20)).toHaveLength(6);
    expect((await account.exportAll()).stores['history']).toHaveLength(2);
  });

  it('keeps a pre-existing local binding when this attempt fails before committing', async () => {
    let failMarker = false;
    const driver = new FakeSqliteDriver({
      failExecute: (sql, params) => {
        if (
          failMarker &&
          sql.includes('INSERT') &&
          params.includes(LOCAL_TRANSFER_ACCOUNT_META_KEY)
        ) {
          return new Error('injected marker failure');
        }
        return undefined;
      },
    });
    const local = await seedLocal(driver);
    const account = await seedAccount(driver);
    const targetId = '01900000-0000-7000-8000-0000000000aa';
    await storageOf(local).transaction('meta', 'readwrite', (tx) =>
      tx.put('meta', {
        key: LOCAL_TRANSFERRED_TO_ACCOUNT_META_KEY,
        value: 'acc1',
      }),
    );
    failMarker = true;
    await expect(
      transferLocalContainerToAccount({
        localStore: local,
        accountStore: account,
        accountId: 'acc1',
        targetProfileId: targetId,
      }),
    ).rejects.toThrow();
    expect(await readLocalTransferAccountMarker(account)).toBeUndefined();
    expect(await readLocalTransferAccountId(local)).toBe('acc1');
  });

  it('blocks a second account when the local claim exists without an account commit and allows a same-account retry', async () => {
    const driver = new FakeSqliteDriver();
    const local = await seedLocal(driver);
    const account = await seedAccount(driver);
    const targetId = '01900000-0000-7000-8000-0000000000aa';
    await storageOf(local).transaction('meta', 'readwrite', (tx) =>
      tx.put('meta', {
        key: LOCAL_TRANSFERRED_TO_ACCOUNT_META_KEY,
        value: 'acc1',
      }),
    );
    expect(await readLocalTransferAccountMarker(account)).toBeUndefined();

    const second = await createStore(driver, 'acc2').open();
    const secondTarget: Profile = {
      profileId: '01900000-0000-7000-8000-0000000000bb',
      kind: 'adult',
      name: 'Second',
      familyVisible: true,
      dataEpoch: 'E2',
      deleted: false,
      createdAt: 1,
    };
    await second.importAll(bundle({ profiles: [secondTarget] }));
    const blocked = await transferLocalContainerToAccount({
      localStore: local,
      accountStore: second,
      accountId: 'acc2',
      targetProfileId: secondTarget.profileId,
    });
    expect(blocked).toEqual({
      status: 'blocked',
      reason: 'transferred-to-other-account',
      accountId: 'acc1',
    });
    expect(await second.countOutbox()).toBe(0);

    const retry = await transferLocalContainerToAccount({
      localStore: local,
      accountStore: account,
      accountId: 'acc1',
      targetProfileId: targetId,
    });
    expect(retry.status).toBe('transferred');
    if (retry.status !== 'transferred') return;
    expect(retry.already).toBe(false);
    expect(retry.counts.history).toBe(2);
    expect(await readLocalTransferAccountId(local)).toBe('acc1');
  });

  it('rejects a local account id, the family profile and a missing target without writing markers', async () => {
    const driver = new FakeSqliteDriver();
    const local = await seedLocal(driver);
    const account = await seedAccount(driver);
    const targetId = '01900000-0000-7000-8000-0000000000aa';
    await expect(
      transferLocalContainerToAccount({
        localStore: local,
        accountStore: account,
        accountId: 'local',
        targetProfileId: targetId,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      transferLocalContainerToAccount({
        localStore: local,
        accountStore: account,
        accountId: 'acc1',
        targetProfileId: FAMILY_PROFILE_ID,
      }),
    ).rejects.toMatchObject({ code: 'PROFILE_FAMILY_READONLY' });
    await expect(
      transferLocalContainerToAccount({
        localStore: local,
        accountStore: account,
        accountId: 'acc1',
        targetProfileId: 'missing-target',
      }),
    ).rejects.toMatchObject({ code: 'PROFILE_NOT_FOUND' });
    expect(await readLocalTransferAccountId(local)).toBeUndefined();
    expect(await readLocalTransferAccountMarker(account)).toBeUndefined();
    expect(await account.pendingOps(20)).toHaveLength(0);
  });
});

describe('account legacy history import', () => {
  it('writes synced events once and does not re-import cleared watches', async () => {
    const driver = new FakeSqliteDriver();
    const account = await seedAccount(driver);
    const profileId = '01900000-0000-7000-8000-0000000000aa';
    const records = [
      {
        mediaType: 'movie' as const,
        tmdbId: 550,
        title: 'Film',
        poster: null,
        year: '1999',
        rating: '8.4',
        watchedAt: 2000,
      },
    ];
    const first = await importLocalHistoryForAccount(account, {
      profileId,
      records,
      now: 5000,
    });
    expect(first).toEqual({ migrated: true, count: 1 });
    const history = await readRows<HistoryEvent>(account, 'history');
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ profileId, tmdbId: 550, dataEpoch: 'E1' });
    const pending = await account.pendingOps(20);
    expect(pending.filter((op) => op.entity === 'history')).toHaveLength(1);

    await account.clearHistory(profileId);
    const second = await importLocalHistoryForAccount(account, {
      profileId,
      records,
      now: 6000,
    });
    expect(second).toEqual({ migrated: false, count: 1 });
    const afterClear = await readRows<HistoryEvent>(account, 'history');
    expect(afterClear.filter((row) => row.deleted !== true)).toHaveLength(0);
  });

  it('skips legacy watches already transferred into the account', async () => {
    const driver = new FakeSqliteDriver();
    const profileId = '01900000-0000-7000-8000-0000000000aa';
    const account = await seedAccount(driver, {}, {
      history: [
        {
          eventId: 'ev-transferred',
          profileId,
          mediaType: 'movie',
          tmdbId: 550,
          season: 0,
          episode: 0,
          positionMs: 0,
          durationMs: 0,
          completed: false,
          startedAt: 2000,
          endedAt: 2000,
          deviceId: 'dev-1',
          deleted: false,
        },
      ],
    });
    const result = await importLocalHistoryForAccount(account, {
      profileId,
      records: [
        {
          mediaType: 'movie' as const,
          tmdbId: 550,
          title: 'Film',
          poster: null,
          year: '1999',
          rating: '8.4',
          watchedAt: 2000,
        },
      ],
      now: 7000,
    });
    expect(result).toEqual({ migrated: true, count: 0 });
    const history = await readRows<HistoryEvent>(account, 'history');
    expect(history).toHaveLength(1);
    const mediaMeta = await readRows<MediaMeta>(account, 'mediaMeta');
    expect(mediaMeta).toHaveLength(1);
    expect(mediaMeta[0]).toMatchObject({
      mediaType: 'movie',
      tmdbId: 550,
      title: 'Film',
    });
    const pending = await account.pendingOps(20);
    expect(pending.filter((op) => op.entity === 'history')).toHaveLength(0);
  });

  it('does not re-import legacy watches after transferring a container with the local import marker', async () => {
    const driver = new FakeSqliteDriver();
    const local = await seedLocal(driver);
    const account = await seedAccount(driver);
    const profileId = '01900000-0000-7000-8000-0000000000aa';
    const result = await transferLocalContainerToAccount({
      localStore: local,
      accountStore: account,
      accountId: 'acc1',
      targetProfileId: profileId,
      now: 12_000,
    });
    expect(result.status).toBe('transferred');
    await account.clearHistory(profileId);
    const again = await importLocalHistoryForAccount(account, {
      profileId,
      records: [
        {
          mediaType: 'movie' as const,
          tmdbId: 550,
          title: 'Film',
          poster: '/film.jpg',
          year: '1999',
          rating: '8.4',
          watchedAt: 2000,
        },
      ],
      now: 13_000,
    });
    expect(again.migrated).toBe(false);
    const history = await readRows<HistoryEvent>(account, 'history');
    expect(history.filter((row) => row.deleted !== true)).toHaveLength(0);
  });
});
