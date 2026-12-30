/**
 * Task 3.3: two-device conflict simulations against the in-memory sync
 * server (SyncServerSim).
 *
 * Spec authority: docs/knowledge/06-Backend/User Data and Sync.md
 * (правила 1-5: seq - единственный порядок; opId идемпотентен; LWW по seq;
 * tombstone доставляется pull'ом).
 */

import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it } from 'vitest';
import { UserDataStore } from '../store.js';
import type { Progress, SyncApi, WatchlistItem } from '../types.js';
import { pushPending } from './pushQueue.js';
import { pullPending } from './pull.js';
import { SyncServerSim } from './simServer.testutil.js';

interface SimDevice {
  store: UserDataStore;
  api: SyncApi;
  deviceId: string;
}

async function readAll<T>(store: UserDataStore, name: string): Promise<T[]> {
  const tx = store.database.db.transaction(name, 'readonly');
  const request = tx.objectStore(name).getAll();
  const rows = await new Promise<T[]>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result as T[]);
    request.onerror = () => reject(request.error);
  });
  return rows;
}

async function putRow(store: UserDataStore, name: string, record: unknown): Promise<void> {
  const tx = store.database.db.transaction(name, 'readwrite');
  tx.objectStore(name).put(record);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function watchlistKey(profileId: string, tmdbId: number): string {
  return JSON.stringify([profileId, 'movie', tmdbId]);
}

function watchlistRow(profileId: string, tmdbId: number, addedAt: number): WatchlistItem {
  return {
    profileId,
    mediaType: 'movie',
    tmdbId,
    addedAt,
    status: 'added',
    updatedAt: addedAt,
    deleted: false,
  };
}

function progressKeyFor(profileId: string, tmdbId: number): string {
  return JSON.stringify([profileId, 'movie', tmdbId, 0, 0]);
}

function progressRow(
  profileId: string,
  tmdbId: number,
  positionMs: number,
  updatedAt: number,
): Progress {
  return {
    profileId,
    mediaType: 'movie',
    tmdbId,
    season: 0,
    episode: 0,
    positionMs,
    durationMs: 7_200_000,
    completed: false,
    // The profile data epoch: putProgress stamps it onto the op, and the
    // push queue only sends progress ops that carry it (spec: the server
    // rejects epoch-less progress/history ops).
    dataEpoch: 'epoch-1',
    updatedAt,
  };
}

describe('two-device sync simulations (task 3.3)', () => {
  let server: SyncServerSim;
  let now: number;
  const nowFn = (): number => now;
  let deviceA: SimDevice;
  let deviceB: SimDevice;

  async function createDevice(
    factory: IDBFactory,
    deviceId: string,
    idPrefix: string,
  ): Promise<SimDevice> {
    let counter = 0;
    const store = new UserDataStore({
      factory,
      now: nowFn,
      randomId: () => `${idPrefix}-${(counter += 1)}`,
    });
    await store.init('acc1');
    const api: SyncApi = {
      push: (req) => server.push(req),
      pull: (cursor, limit, generation) => server.pull(cursor, limit, generation),
      bootstrap: () => server.bootstrap(),
    };
    return { store, api, deviceId };
  }

  beforeEach(async () => {
    server = new SyncServerSim();
    now = 1_000;
    // Two independent device storages, one account, one server.
    deviceA = await createDevice(new IDBFactory(), 'dev-a', 'op-a');
    deviceB = await createDevice(new IDBFactory(), 'dev-b', 'op-b');
  });

  function pushA(): ReturnType<typeof pushPending> {
    return pushPending({ store: deviceA.store, api: deviceA.api, deviceId: deviceA.deviceId, now: nowFn });
  }
  function pushB(): ReturnType<typeof pushPending> {
    return pushPending({ store: deviceB.store, api: deviceB.api, deviceId: deviceB.deviceId, now: nowFn });
  }

  it('A adds a watchlist item, B deletes it: the later seq wins on both devices', async () => {
    // A adds (offline row + op, as the app layer does).
    await deviceA.store.enqueue({
      entity: 'watchlist',
      entityKey: watchlistKey('p1', 7),
      fields: watchlistRow('p1', 7, 10),
    });
    await putRow(deviceA.store, 'watchlist', watchlistRow('p1', 7, 10));
    const pushed = await pushA();
    expect(pushed.applied).toEqual(['op-a-1']);

    // B pulls and sees the live item.
    const pulled = await pullPending(deviceB.api, deviceB.store);
    expect(pulled.applied).toBe(1);
    expect((await readAll<WatchlistItem>(deviceB.store, 'watchlist'))[0]!.deleted).toBe(false);

    // B deletes: tombstone op with a NEWER server seq.
    await deviceB.store.enqueue({
      entity: 'watchlist',
      entityKey: watchlistKey('p1', 7),
      fields: { ...watchlistRow('p1', 7, 10), deleted: true },
      deleted: true,
    });
    await putRow(deviceB.store, 'watchlist', { ...watchlistRow('p1', 7, 10), deleted: true });
    const deleted = await pushB();
    expect(deleted.applied).toEqual(['op-b-1']);

    // A pulls: A never pulled before, so the feed replays BOTH revisions
    // (add seq 1, then the tombstone seq 2) in order; the tombstone wins.
    const again = await pullPending(deviceA.api, deviceA.store);
    expect(again.applied).toBe(2);
    expect(again.cursor).toBe(2);
    const rows = await readAll<WatchlistItem>(deviceA.store, 'watchlist');
    expect(rows).toHaveLength(1); // one card, not a duplicate
    expect(rows[0]!.deleted).toBe(true);

    // The server holds exactly two revisions (add, delete) - no duplicates.
    expect(server.revisionCount('watchlist', watchlistKey('p1', 7))).toBe(2);
  });

  it('A watches till 10:00, B till 20:00: after sync BOTH see 20:00 (LWW by seq)', async () => {
    // A: position 10:00 (600000 ms).
    await deviceA.store.putProgress(progressRow('p1', 550, 600_000, 100));
    // B: position 20:00 (1200000 ms), committed LATER on the server.
    await deviceB.store.putProgress(progressRow('p1', 550, 1_200_000, 200));

    expect((await pushA()).applied).toEqual(['op-a-1']); // server seq 1
    expect((await pushB()).applied).toEqual(['op-b-1']); // server seq 2

    // Both pull: the last committed revision (20:00) wins everywhere.
    const pulledA = await pullPending(deviceA.api, deviceA.store);
    const pulledB = await pullPending(deviceB.api, deviceB.store);
    expect(pulledA.cursor).toBe(2);
    expect(pulledB.cursor).toBe(2);

    const rowsA = await readAll<Progress>(deviceA.store, 'progress');
    const rowsB = await readAll<Progress>(deviceB.store, 'progress');
    expect(rowsA).toHaveLength(1);
    expect(rowsB).toHaveLength(1);
    expect(rowsA[0]!.positionMs).toBe(1_200_000);
    expect(rowsB[0]!.positionMs).toBe(1_200_000);
  });

  it('A offline with 3 ops: after reconnect all are applied; re-push creates no duplicates', async () => {
    // A is offline and queues 3 watchlist adds.
    for (const tmdbId of [1, 2, 3]) {
      await deviceA.store.enqueue({
        entity: 'watchlist',
        entityKey: watchlistKey('p1', tmdbId),
        fields: watchlistRow('p1', tmdbId, tmdbId * 10),
      });
      await putRow(deviceA.store, 'watchlist', watchlistRow('p1', tmdbId, tmdbId * 10));
    }

    // Meanwhile B pushes one item (server seq 1).
    await deviceB.store.enqueue({
      entity: 'watchlist',
      entityKey: watchlistKey('p1', 4),
      fields: watchlistRow('p1', 4, 40),
    });
    expect((await pushB()).applied).toEqual(['op-b-1']);

    // A reconnects: all 3 ops are pushed (seq 2-4) and the pull delivers
    // everything A missed, including B's item.
    const pushed = await pushA();
    expect(pushed.applied).toEqual(['op-a-1', 'op-a-2', 'op-a-3']);
    const pulled = await pullPending(deviceA.api, deviceA.store);
    expect(pulled.applied).toBe(4); // B's item + A's own 3 (idempotent re-puts)
    expect(pulled.cursor).toBe(4);
    const rows = await readAll<WatchlistItem>(deviceA.store, 'watchlist');
    expect(rows.map((r) => r.tmdbId).sort((x, y) => x - y)).toEqual([1, 2, 3, 4]);
    expect(await deviceA.store.getCursor()).toBe(4);

    // Re-push: the outbox is empty -> nothing is sent, nothing duplicates.
    const pushCallsBefore = server.pushCalls;
    const again = await pushA();
    expect(again.pushed).toBe(0);
    expect(server.pushCalls).toBe(pushCallsBefore);
    expect(server.totalRevisions()).toBe(4);

    // Lost ack: the server committed the op but the response was lost;
    // the retry is idempotent by opId (rule 2) and creates no duplicate.
    const lostAckApi: SyncApi = {
      async push(req) {
        await server.push(req);
        throw new Error('response lost');
      },
      pull: (cursor, limit, generation) => server.pull(cursor, limit, generation),
      bootstrap: () => server.bootstrap(),
    };
    await deviceA.store.enqueue({
      entity: 'watchlist',
      entityKey: watchlistKey('p1', 5),
      fields: watchlistRow('p1', 5, 50),
    });
    const failed = await pushPending({
      store: deviceA.store,
      api: lostAckApi,
      deviceId: deviceA.deviceId,
      now: nowFn,
    });
    expect(failed.networkError).toBe(true);
    // The op stays in the outbox (retry), but the server already has it.
    now += 2_000; // leave the backoff window
    const retried = await pushA();
    expect(retried.applied).toEqual(['op-a-4']);
    expect(server.revisionCount('watchlist', watchlistKey('p1', 5))).toBe(1);
    expect(server.totalRevisions()).toBe(5);
  });

  it('clock skew: clientTime in the past/future never affects the commit order', async () => {
    const YEAR = 365 * 24 * 3_600_000;
    const key = progressKeyFor('p1', 550);

    // A queues two edits of the SAME entity: the first with a clientTime
    // far in the FUTURE, the second far in the PAST. Direct enqueues carry
    // the profile epoch explicitly (progress ops are unpushable without it).
    await deviceA.store.enqueue({
      entity: 'progress',
      entityKey: key,
      fields: progressRow('p1', 550, 100, 10),
      profileDataEpoch: 'epoch-1',
      clientTime: now + 10 * YEAR,
    });
    await deviceA.store.enqueue({
      entity: 'progress',
      entityKey: key,
      fields: progressRow('p1', 550, 200, 20),
      profileDataEpoch: 'epoch-1',
      clientTime: now - 10 * YEAR,
    });
    // One push, queue order: seq 1 = 100, seq 2 = 200 (last commit wins).
    expect((await pushA()).applied).toEqual(['op-a-1', 'op-a-2']);

    // Cross-device: B commits a clientTime-future edit FIRST (seq 3),
    // A commits a clientTime-past edit AFTER (seq 4).
    await deviceB.store.enqueue({
      entity: 'progress',
      entityKey: key,
      fields: progressRow('p1', 550, 300, 30),
      profileDataEpoch: 'epoch-1',
      clientTime: now + 20 * YEAR,
    });
    expect((await pushB()).applied).toEqual(['op-b-1']);
    await deviceA.store.enqueue({
      entity: 'progress',
      entityKey: key,
      fields: progressRow('p1', 550, 400, 40),
      profileDataEpoch: 'epoch-1',
      clientTime: now - 20 * YEAR,
    });
    expect((await pushA()).applied).toEqual(['op-a-3']);

    // If clientTime decided anything, B's future-stamped 300 would win.
    // The server seq (commit order) decides: 400 is the last commit.
    await pullPending(deviceA.api, deviceA.store);
    await pullPending(deviceB.api, deviceB.store);
    const rowsA = await readAll<Progress>(deviceA.store, 'progress');
    const rowsB = await readAll<Progress>(deviceB.store, 'progress');
    expect(rowsA).toHaveLength(1); // no duplicate progress rows
    expect(rowsB).toHaveLength(1);
    expect(rowsA[0]!.positionMs).toBe(400);
    expect(rowsB[0]!.positionMs).toBe(400);
    expect(server.revisionCount('progress', key)).toBe(4);
  });
});
