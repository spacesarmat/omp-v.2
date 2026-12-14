import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it } from 'vitest';
import { UserDataStore } from './store.js';
import type { UserDataDatabase } from './database.js';
import type { OutboxOp, Progress } from './types.js';

const PROGRESS: Progress = {
  profileId: 'p1',
  mediaType: 'movie',
  tmdbId: 550,
  season: 0,
  episode: 0,
  positionMs: 60000,
  durationMs: 5400000,
  completed: false,
  updatedAt: 1733900000000,
  dataEpoch: 'epoch-1',
};

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('aborted'));
    tx.onerror = () => reject(tx.error ?? new Error('error'));
  });
}

async function readAll<T>(db: UserDataDatabase, store: string): Promise<T[]> {
  const tx = db.db.transaction(store, 'readonly');
  const result = await new Promise<T[]>((resolve, reject) => {
    const req = tx.objectStore(store).getAll();
    req.onsuccess = () => resolve(req.result as T[]);
    req.onerror = () => reject(req.error);
  });
  await txDone(tx);
  return result;
}

describe('UserDataStore (task 2.2: atomic writes and outbox)', () => {
  let factory: IDBFactory;
  let seq: number;
  let store: UserDataStore;

  beforeEach(async () => {
    factory = new IDBFactory();
    seq = 0;
    store = new UserDataStore({
      factory,
      now: () => (seq += 1000),
      randomId: (() => {
        let n = 0;
        return () => `op-${(n += 1)}`;
      })(),
    });
    await store.init('acc1');
  });

  it('putProgress writes progress AND its outbox op in one transaction', async () => {
    await store.putProgress(PROGRESS);
    const progressRows = await readAll<Progress>(store.database, 'progress');
    expect(progressRows).toEqual([PROGRESS]);
    const ops = await readAll<OutboxOp>(store.database, 'outbox');
    expect(ops).toHaveLength(1);
    expect(ops[0]?.entity).toBe('progress');
    expect(ops[0]?.entityKey).toBe(
      JSON.stringify(['p1', 'movie', 550, 0, 0]),
    );
    expect(ops[0]?.fields).toEqual(PROGRESS);
    expect(ops[0]?.profileDataEpoch).toBe('epoch-1');
    expect(ops[0]?.createdAt).toBeGreaterThan(0);
  });

  it('a failing transaction leaves NEITHER data NOR op behind', async () => {
    // Missing keyPath component (tmdbId) makes the progress put fail; the
    // transaction must roll back the whole write.
    const broken = { ...PROGRESS, tmdbId: undefined as unknown as number };
    await expect(store.putProgress(broken)).rejects.toThrow();
    expect(await readAll(store.database, 'progress')).toEqual([]);
    expect(await readAll(store.database, 'outbox')).toEqual([]);
  });

  it('re-putting with the same opId updates without duplicating', async () => {
    await store.putProgress(PROGRESS, { opId: 'op-fixed' });
    await store.putProgress({ ...PROGRESS, positionMs: 120000 }, { opId: 'op-fixed' });
    const progressRows = await readAll<Progress>(store.database, 'progress');
    expect(progressRows).toHaveLength(1);
    expect(progressRows[0]?.positionMs).toBe(120000);
    const ops = await readAll<OutboxOp>(store.database, 'outbox');
    expect(ops).toHaveLength(1); // same opId -> replaced, not duplicated
    expect(ops[0]?.opId).toBe('op-fixed');
  });

  it('generated opIds are unique per putProgress', async () => {
    await store.putProgress(PROGRESS);
    await store.putProgress({ ...PROGRESS, tmdbId: 551 });
    const ops = await readAll<OutboxOp>(store.database, 'outbox');
    expect(ops).toHaveLength(2);
    expect(new Set(ops.map((o) => o.opId)).size).toBe(2);
  });

  it('enqueue stores a custom op and pendingOps returns them in createdAt order with limit', async () => {
    await store.enqueue({
      entity: 'watchlist',
      entityKey: 'k2',
      fields: { a: 2 },
    });
    await store.enqueue({
      entity: 'favorites',
      entityKey: 'k1',
      fields: { a: 1 },
      createdAt: 5,
    });
    const pending = await store.pendingOps(10);
    expect(pending.map((o) => o.entity)).toEqual(['favorites', 'watchlist']); // createdAt 5 first
    const limited = await store.pendingOps(1);
    expect(limited).toHaveLength(1);
    expect(limited[0]?.entity).toBe('favorites');
  });

  it('ackOps removes exactly the acknowledged ops', async () => {
    await store.enqueue({ entity: 'progress', entityKey: 'a', fields: {} });
    await store.enqueue({ entity: 'progress', entityKey: 'b', fields: {} });
    await store.enqueue({ entity: 'progress', entityKey: 'c', fields: {} });
    const all = await store.pendingOps(10);
    expect(all).toHaveLength(3);
    const first = all[0]!;
    const third = all[2]!;
    await store.ackOps([first.opId, third.opId]);
    const remaining = await store.pendingOps(10);
    expect(remaining.map((o) => o.entityKey)).toEqual(['b']);
  });

  it('cursor round-trips through meta and defaults to 0', async () => {
    expect(await store.getCursor()).toBe(0);
    await store.setCursor(42);
    expect(await store.getCursor()).toBe(42);
    await store.setCursor(7);
    expect(await store.getCursor()).toBe(7);
  });

  it('putProgress before init() is rejected with a clear error', async () => {
    const fresh = new UserDataStore({ factory, now: () => 1 });
    await expect(fresh.putProgress(PROGRESS)).rejects.toThrow(/init/i);
  });
});
