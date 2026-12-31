/// <reference types="node" />
// WP6 mobile orchestration tests: prompt inspection, commit + cleanup, retry
// after a failed local delete, legacy key deletion and second-account block.

import { describe, expect, it } from 'vitest';
import {
  EXPORT_FORMAT,
  importLocalHistory,
  recordLocalHistory,
  type HistoryEvent,
  type Profile,
} from '@omp/userdata';
import {
  executeLocalTransfer,
  inspectLocalTransfer,
} from './localTransfer';
import { createNodeSqliteDriver, openLocalStore } from './history.testutil';

const TARGET_ID = '01900000-0000-7000-8000-0000000000aa';

function accountTarget(overrides: Partial<Profile> = {}): Profile {
  return {
    profileId: TARGET_ID,
    kind: 'adult',
    name: 'Target',
    familyVisible: true,
    dataEpoch: 'E1',
    deleted: false,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

async function setup() {
  const driver = createNodeSqliteDriver();
  const local = await openLocalStore(driver, 'local');
  await importLocalHistory(local, {
    records: [
      {
        mediaType: 'movie',
        tmdbId: 550,
        title: 'Film',
        poster: '/film.jpg',
        year: '1999',
        rating: '8.4',
        watchedAt: 2000,
      },
      {
        mediaType: 'tv',
        tmdbId: 1399,
        title: 'Show',
        poster: '/show.jpg',
        year: '2011',
        rating: '9.2',
        watchedAt: 1000,
      },
    ],
    deviceName: 'Pixel',
    now: 5000,
  });
  const account = await openLocalStore(driver, 'acc1');
  await account.importAll({
    format: EXPORT_FORMAT,
    schemaVersion: 2,
    exportedAt: 1,
    stores: { profiles: [accountTarget()] },
  });
  return { driver, local, account };
}

describe('mobile localTransfer', () => {
  it('builds the prompt only from live local data and account profiles', async () => {
    const { local, account } = await setup();
    const state = await inspectLocalTransfer({
      localStore: local,
      accountStore: account,
      accountId: 'acc1',
    });
    expect(state.kind).toBe('prompt');
    if (state.kind !== 'prompt') return;
    expect(state.prompt.counts).toEqual({
      history: 2,
      progress: 2,
      watchlist: 2,
      mediaMeta: 2,
    });
    expect(state.prompt.profiles).toEqual([
      {
        profileId: TARGET_ID,
        name: 'Target',
        familyVisible: true,
        dataEpoch: 'E1',
      },
    ]);
    expect(state.prompt.reconciliation).toBeUndefined();
  });

  it('executes the transfer, deletes the legacy key and removes the local database', async () => {
    const { driver, local, account } = await setup();
    let legacyDeletes = 0;
    let closeCalls = 0;
    const result = await executeLocalTransfer({
      localStore: local,
      accountStore: account,
      accountId: 'acc1',
      targetProfileId: TARGET_ID,
      closeLocalStore: () => {
        closeCalls += 1;
        local.close();
      },
      deleteLocalDatabase: async () => {
        expect(driver.db('omp-userdata-local')).toBeDefined();
        await driver.deleteDatabase('omp-userdata-local');
      },
      deleteLegacyHistory: async () => {
        legacyDeletes += 1;
      },
      now: 12_000,
    });
    expect(result).toEqual({
      status: 'transferred',
      already: false,
      localDeleted: true,
      counts: {
        history: 2,
        progress: 2,
        watchlist: 2,
        mediaMeta: 2,
        outbox: 6,
      },
    });
    expect(legacyDeletes).toBe(1);
    expect(closeCalls).toBe(1);
    expect(driver.db('omp-userdata-local')).toBeUndefined();
    const history = (await account.exportAll()).stores['history'] as HistoryEvent[];
    expect(history).toHaveLength(2);
    expect(history.every((row) => row.profileId === TARGET_ID)).toBe(true);
    expect(await account.countOutbox()).toBe(6);
  });

  it('retries cleanup after a failed local delete without duplicating account data', async () => {
    const { driver, local, account } = await setup();
    let deleteCalls = 0;
    const first = await executeLocalTransfer({
      localStore: local,
      accountStore: account,
      accountId: 'acc1',
      targetProfileId: TARGET_ID,
      closeLocalStore: () => local.close(),
      deleteLocalDatabase: async () => {
        deleteCalls += 1;
        throw new Error('delete failed');
      },
    });
    expect(first.status).toBe('transferred');
    if (first.status !== 'transferred') return;
    expect(first.localDeleted).toBe(false);
    expect(await account.countOutbox()).toBe(6);
    expect((await account.exportAll()).stores['history']).toHaveLength(2);

    // The service re-opens the still-existing local database on the next
    // prompt check; its account marker reports already transferred.
    const reopened = await openLocalStore(driver, 'local');
    const state = await inspectLocalTransfer({
      localStore: reopened,
      accountStore: account,
      accountId: 'acc1',
    });
    expect(state.kind).toBe('already');

    const retry = await executeLocalTransfer({
      localStore: reopened,
      accountStore: account,
      accountId: 'acc1',
      targetProfileId: 'ignored-because-already',
      closeLocalStore: () => reopened.close(),
      deleteLocalDatabase: async () => {
        deleteCalls += 1;
        expect(driver.db('omp-userdata-local')).toBeDefined();
        await driver.deleteDatabase('omp-userdata-local');
      },
    });
    expect(retry.status).toBe('transferred');
    if (retry.status !== 'transferred') return;
    expect(retry.already).toBe(true);
    expect(retry.localDeleted).toBe(true);
    expect(deleteCalls).toBe(2);
    expect(await account.countOutbox()).toBe(6);
    expect((await account.exportAll()).stores['history']).toHaveLength(2);
    expect(driver.db('omp-userdata-local')).toBeUndefined();
  });

  it('blocks transfer into a second account and leaves the second container untouched', async () => {
    const { driver, local, account } = await setup();
    const first = await executeLocalTransfer({
      localStore: local,
      accountStore: account,
      accountId: 'acc1',
      targetProfileId: TARGET_ID,
      closeLocalStore: () => local.close(),
      deleteLocalDatabase: async () => undefined,
    });
    expect(first.status).toBe('transferred');

    const second = await openLocalStore(driver, 'acc2');
    await second.importAll({
      format: EXPORT_FORMAT,
      schemaVersion: 2,
      exportedAt: 1,
      stores: {
        profiles: [
          accountTarget({
            profileId: '01900000-0000-7000-8000-0000000000bb',
            name: 'Second',
            dataEpoch: 'E2',
          }),
        ],
      },
    });
    const reopened = await openLocalStore(driver, 'local');
    const state = await inspectLocalTransfer({
      localStore: reopened,
      accountStore: second,
      accountId: 'acc2',
    });
    expect(state).toEqual({ kind: 'blocked', accountId: 'acc1' });
    const blocked = await executeLocalTransfer({
      localStore: reopened,
      accountStore: second,
      accountId: 'acc2',
      targetProfileId: '01900000-0000-7000-8000-0000000000bb',
      closeLocalStore: () => reopened.close(),
      deleteLocalDatabase: async () => undefined,
    });
    expect(blocked).toEqual({
      status: 'blocked',
      reason: 'transferred-to-other-account',
      accountId: 'acc1',
    });
    expect(await second.countOutbox()).toBe(0);
    expect((await second.exportAll()).stores['history']).toEqual([]);
  });

  it('offers a fresh local container instead of cleaning it up with an old marker', async () => {
    const { driver, local, account } = await setup();
    const result = await executeLocalTransfer({
      localStore: local,
      accountStore: account,
      accountId: 'acc1',
      targetProfileId: TARGET_ID,
      closeLocalStore: () => undefined,
      deleteLocalDatabase: async () => undefined,
    });
    expect(result.status).toBe('transferred');
    const raw = driver.db('omp-userdata-local')!;

    // Simulate a crash between the account commit and the local marker write:
    // the container id still matches the account marker, so cleanup is allowed.
    raw.prepare("DELETE FROM meta WHERE key = 'transferredToAccountId'").run();
    const crashState = await inspectLocalTransfer({
      localStore: local,
      accountStore: account,
      accountId: 'acc1',
    });
    expect(crashState.kind).toBe('already');

    // Simulate a fresh local container created after the transfer (new id and
    // new watch history): it must not be reported as already transferred.
    raw
      .prepare("UPDATE meta SET data = ? WHERE key = 'deviceId'")
      .run(JSON.stringify({ key: 'deviceId', value: 'fresh-local-device' }));
    const freshState = await inspectLocalTransfer({
      localStore: local,
      accountStore: account,
      accountId: 'acc1',
    });
    expect(freshState.kind).toBe('prompt');
    const count = raw.prepare('SELECT COUNT(*) AS c FROM history').get() as {
      c: number,
    };
    expect(count.c).toBe(2);
  });

  it('reports a fresh empty local container as already transferred', async () => {
    const { local, account } = await setup();
    const result = await executeLocalTransfer({
      localStore: local,
      accountStore: account,
      accountId: 'acc1',
      targetProfileId: TARGET_ID,
      closeLocalStore: () => undefined,
      deleteLocalDatabase: async () => undefined,
    });
    expect(result.status).toBe('transferred');
    const freshDriver = createNodeSqliteDriver();
    const fresh = await openLocalStore(freshDriver, 'local');
    const state = await inspectLocalTransfer({
      localStore: fresh,
      accountStore: account,
      accountId: 'acc1',
    });
    expect(state.kind).toBe('already');
  });

  it('offers and copies new local writes after a failed cleanup instead of deleting them', async () => {
    const { local, account } = await setup();
    const first = await executeLocalTransfer({
      localStore: local,
      accountStore: account,
      accountId: 'acc1',
      targetProfileId: TARGET_ID,
      closeLocalStore: () => undefined,
      deleteLocalDatabase: async () => {
        throw new Error('delete failed');
      },
    });
    expect(first).toMatchObject({
      status: 'transferred',
      localDeleted: false,
    });
    await recordLocalHistory(local, {
      mediaType: 'movie',
      tmdbId: 680,
      title: 'New Film',
      poster: null,
      year: '1994',
      rating: '8.9',
      watchedAt: 9000,
    });
    const state = await inspectLocalTransfer({
      localStore: local,
      accountStore: account,
      accountId: 'acc1',
    });
    expect(state.kind).toBe('prompt');
    const second = await executeLocalTransfer({
      localStore: local,
      accountStore: account,
      accountId: 'acc1',
      targetProfileId: TARGET_ID,
      closeLocalStore: () => undefined,
      deleteLocalDatabase: async () => undefined,
      now: 13_000,
    });
    expect(second).toMatchObject({
      status: 'transferred',
      already: false,
      counts: { history: 1 },
    });
    const history = (await account.exportAll()).stores['history'] as HistoryEvent[];
    expect(history).toHaveLength(3);
    expect(await account.countOutbox()).toBe(9);
    const after = await inspectLocalTransfer({
      localStore: local,
      accountStore: account,
      accountId: 'acc1',
    });
    expect(after.kind).toBe('already');
  });

  it('returns none when the local container has no live data', async () => {
    const driver = createNodeSqliteDriver();
    const local = await openLocalStore(driver, 'local');
    const account = await openLocalStore(driver, 'acc1');
    await account.importAll({
      format: EXPORT_FORMAT,
      schemaVersion: 2,
      exportedAt: 1,
      stores: { profiles: [accountTarget()] },
    });
    const state = await inspectLocalTransfer({
      localStore: local,
      accountStore: account,
      accountId: 'acc1',
    });
    expect(state).toEqual({ kind: 'none' });
  });
});
