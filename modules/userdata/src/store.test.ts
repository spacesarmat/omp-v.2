import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  mergePendingTombstoneCleanupInTx,
  readGenerationInTx,
  recordAppliedWipeEpochsInTx,
  setCursorInTx,
  setGenerationInTx,
  UserDataStore,
} from './store.js';
import type { UserDataDatabase } from './database.js';
import { wrapIdbDatabase } from './storage/idbBackend.js';
import type { StorageTransaction } from './storage/types.js';
import type { HistoryEvent, OutboxOp, Progress, WatchlistItem } from './types.js';

function withTx<T>(
  store: UserDataStore,
  stores: string | readonly string[],
  fn: (tx: StorageTransaction) => Promise<T> | T,
): Promise<T> {
  return wrapIdbDatabase(store.database).transaction(stores, 'readwrite', fn);
}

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

async function putRaw(db: UserDataDatabase, store: string, record: unknown): Promise<void> {
  const tx = db.db.transaction(store, 'readwrite');
  tx.objectStore(store).put(record);
  await txDone(tx);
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

  // countOutbox (ADR-030 app-wiring slice 2): the logout backup decision
  // asks "is anything left undelivered?" - held ops count as remaining.
  it('countOutbox is zero on a fresh store', async () => {
    expect(await store.countOutbox()).toBe(0);
  });

  it('countOutbox counts enqueued ops', async () => {
    await store.enqueue({ entity: 'progress', entityKey: 'a', fields: {} });
    await store.enqueue({ entity: 'progress', entityKey: 'b', fields: {} });
    expect(await store.countOutbox()).toBe(2);
  });

  it('countOutbox includes held ops', async () => {
    await store.enqueue({ entity: 'watchlist', entityKey: 'k1', fields: {} });
    const ops = await store.pendingOps(10);
    expect(ops).toHaveLength(1);
    await store.updateOutboxOp(ops[0]!.opId, { hold: 'consent' });
    expect(await store.countOutbox()).toBe(1);
  });

  // releaseDeviceHolds (ADR-030 D5.2/F4): after a successful device
  // registration the caller clears EVERY DEVICE_UNKNOWN hold - the sweep
  // walks the whole outbox with an IDB cursor, so holds beyond any page
  // size are still released. Only deviceUnknown holds are touched (consent
  // holds belong to the consent flow); missing ops are no-ops.
  it('releaseDeviceHolds clears only deviceUnknown holds and returns the count', async () => {
    await store.enqueue({ entity: 'progress', entityKey: 'a', fields: {} });
    await store.enqueue({ entity: 'watchlist', entityKey: 'b', fields: {} });
    await store.enqueue({ entity: 'progress', entityKey: 'c', fields: {} });
    const ops = await store.pendingOps(10);
    await store.updateOutboxOp(ops[0]!.opId, { hold: 'deviceUnknown' });
    await store.updateOutboxOp(ops[1]!.opId, { hold: 'consent' });
    expect(await store.releaseDeviceHolds()).toBe(1);
    const after = await store.pendingOps(10);
    expect(after[0]!.hold).toBeUndefined();
    // The consent hold must survive the device-hold sweep.
    expect(after[1]!.hold).toBe('consent');
    expect(after[2]!.hold).toBeUndefined();
    // Idempotent: nothing deviceUnknown left.
    expect(await store.releaseDeviceHolds()).toBe(0);
  });

  it('releaseDeviceHolds sweeps the whole queue (no paging window)', async () => {
    // 1200 ops with every third held: the sweep must release ALL of them
    // (the old page-based window would have missed most).
    for (let i = 0; i < 1200; i += 1) {
      await store.enqueue({ entity: 'progress', entityKey: 'k' + i, fields: {} });
    }
    const all = await store.pendingOps(2000);
    expect(all).toHaveLength(1200);
    let expected = 0;
    for (let i = 0; i < all.length; i += 3) {
      await store.updateOutboxOp(all[i]!.opId, { hold: 'deviceUnknown' });
      expected += 1;
    }
    expect(await store.releaseDeviceHolds()).toBe(expected);
    const ops = await store.pendingOps(2000);
    expect(ops.filter((o) => o.hold === 'deviceUnknown')).toHaveLength(0);
  });

  it('releaseDeviceHolds is a no-op with nothing held', async () => {
    expect(await store.releaseDeviceHolds()).toBe(0);
  });

  it('countOutbox drops acked ops', async () => {
    await store.enqueue({ entity: 'progress', entityKey: 'a', fields: {} });
    await store.enqueue({ entity: 'progress', entityKey: 'b', fields: {} });
    const all = await store.pendingOps(10);
    expect(all).toHaveLength(2);
    await store.ackOps(all.map((o) => o.opId));
    expect(await store.countOutbox()).toBe(0);
  });

  it('cursor round-trips through meta and defaults to 0', async () => {
    expect(await store.getCursor()).toBe(0);
    await store.setCursor(42);
    expect(await store.getCursor()).toBe(42);
    await store.setCursor(7);
    expect(await store.getCursor()).toBe(7);
  });

  // Wipe generation (ADR-029): device-local server state stored next to the
  // cursor; missing == 0 (backward-compat convention).
  it('generation round-trips through meta and defaults to 0', async () => {
    expect(await store.getGeneration()).toBe(0);
    await store.setGeneration(5);
    expect(await store.getGeneration()).toBe(5);
    await store.setGeneration(0);
    expect(await store.getGeneration()).toBe(0);
  });

  // Atomic push snapshot (Greptile P1, PR #48): the outbox, cursor and wipe
  // generation of ONE push round are read in a SINGLE transaction, so a wipe
  // committed by another sync consumer can never interleave with the batch.
  it('readPushSnapshot returns the ops, cursor and generation together', async () => {
    const empty = await store.readPushSnapshot(10);
    expect(empty.ops).toEqual([]);
    expect(empty.cursor).toBe(0);
    expect(empty.generation).toBe(0);

    await store.setCursor(5);
    await store.setGeneration(2);
    await store.enqueue({
      entity: 'watchlist',
      entityKey: '["p1","movie",8]',
      fields: { profileId: 'p1', mediaType: 'movie', tmdbId: 8, addedAt: 11 },
    });

    const snap = await store.readPushSnapshot(10);
    expect(snap.cursor).toBe(5);
    expect(snap.generation).toBe(2);
    expect(snap.ops).toHaveLength(1);
    expect(snap.ops[0]!.entityKey).toBe('["p1","movie",8]');
  });

  it('setGenerationInTx/readGenerationInTx commit atomically with the cursor', async () => {
    // The pull/bootstrap apply writes cursor AND generation in ONE transaction:
    // an interrupted apply must never leave the generation of an unapplied
    // snapshot behind. The in-tx read sees the committed value; the in-tx
    // writes are visible only after commit.
    await store.setCursor(11);
    await store.setGeneration(2);
    const seen: number[] = [];
    await withTx(store, ['meta'], async (tx) => {
      seen.push(await readGenerationInTx(tx));
      await setCursorInTx(tx, 20);
      await setGenerationInTx(tx, 3);
    });
    expect(seen).toEqual([2]); // in-tx read: the committed value
    expect(await store.getCursor()).toBe(20);
    expect(await store.getGeneration()).toBe(3);
  });

  it('putProgress before init() is rejected with a clear error', async () => {
    const fresh = new UserDataStore({ factory, now: () => 1 });
    await expect(fresh.putProgress(PROGRESS)).rejects.toThrow(/init/i);
  });
});

// ---------- task 2.3: continue watching and history ----------

function histEvent(n: number, over: Partial<HistoryEvent> = {}): HistoryEvent {
  return {
    eventId: `ev-${String(n)}`,
    profileId: 'p1',
    mediaType: 'movie',
    tmdbId: 550,
    season: 0,
    episode: 0,
    positionMs: 1000,
    durationMs: 100000,
    completed: false,
    startedAt: 1733900000000 + n,
    deviceId: 'dev-1',
    dataEpoch: 'epoch-1',
    ...over,
  };
}

function progressOver(over: Partial<Progress>): Progress {
  return { ...PROGRESS, ...over };
}

describe('UserDataStore (task 2.3: continue watching and history)', () => {
  let store: UserDataStore;

  beforeEach(async () => {
    const factory = new IDBFactory();
    let seq = 0;
    store = new UserDataStore({ factory, now: () => (seq += 1000) });
    await store.init('acc1');
  });

  it('continue watching includes movies past 2% and excludes completed or tiny positions', async () => {
    await store.putProgress(progressOver({ tmdbId: 1, durationMs: 100000, positionMs: 5000 })); // 5% -> in
    await store.putProgress(progressOver({ tmdbId: 2, durationMs: 100000, completed: true, positionMs: 5000 })); // completed -> out
    await store.putProgress(progressOver({ tmdbId: 3, durationMs: 100000, positionMs: 1000 })); // 1% -> out
    const items = await store.listContinueWatching(10);
    expect(items.map((i) => i.tmdbId)).toEqual([1]);
  });

  it('continue watching treats exactly 2% as not started enough (strict >)', async () => {
    await store.putProgress(progressOver({ tmdbId: 4, positionMs: 2000, durationMs: 100000 })); // exactly 2% -> out
    expect(await store.listContinueWatching(10)).toEqual([]);
  });

  it('series continue watching returns the latest eligible episode', async () => {
    const tv = { mediaType: 'tv' as const, tmdbId: 1399, profileId: 'p1', durationMs: 100000 };
    await store.putProgress(progressOver({ ...tv, season: 1, episode: 1, positionMs: 5000, updatedAt: 100 }));
    await store.putProgress(progressOver({ ...tv, season: 1, episode: 2, positionMs: 5000, updatedAt: 200 }));
    await store.putProgress(progressOver({ ...tv, season: 1, episode: 3, completed: true, updatedAt: 300 })); // completed -> skipped
    await store.putProgress(progressOver({ ...tv, season: 2, episode: 1, positionMs: 500, updatedAt: 400 })); // 0.5% -> not eligible
    const items = await store.listContinueWatching(10);
    expect(items).toHaveLength(1);
    expect(items[0]?.season).toBe(1);
    expect(items[0]?.episode).toBe(2);
  });

  it('continue watching is sorted by updatedAt desc and respects the limit', async () => {
    await store.putProgress(progressOver({ tmdbId: 1, durationMs: 100000, positionMs: 5000, updatedAt: 100 }));
    await store.putProgress(progressOver({ tmdbId: 2, durationMs: 100000, positionMs: 5000, updatedAt: 300 }));
    await store.putProgress(progressOver({ tmdbId: 3, durationMs: 100000, positionMs: 5000, updatedAt: 200 }));
    const items = await store.listContinueWatching(2);
    expect(items.map((i) => i.tmdbId)).toEqual([2, 3]);
  });

  it('addHistory writes the event and its outbox op atomically', async () => {
    const event = histEvent(1);
    await store.addHistory(event);
    expect(await readAll(store.database, 'history')).toEqual([event]);
    const ops = await readAll<OutboxOp>(store.database, 'outbox');
    expect(ops).toHaveLength(1);
    expect(ops[0]?.entity).toBe('history');
    expect(ops[0]?.entityKey).toBe('ev-1');
    expect(ops[0]?.fields).toEqual(event);
    expect(ops[0]?.profileDataEpoch).toBe('epoch-1');
  });

  it('addHistory rejects malformed events', async () => {
    await expect(store.addHistory(histEvent(1, { eventId: '' }))).rejects.toThrow();
    await expect(store.addHistory(histEvent(1, { profileId: '' }))).rejects.toThrow();
  });

  it('listHistory returns newest first with cursor pagination', async () => {
    for (const n of [1, 2, 3, 4]) {
      await store.addHistory(histEvent(n, { startedAt: 1000 * n }));
    }
    const page1 = await store.listHistory(0, 2);
    expect(page1.events.map((e) => e.eventId)).toEqual(['ev-4', 'ev-3']);
    expect(page1.nextCursor).toBe(3000);
    const page2 = await store.listHistory(page1.nextCursor ?? 0, 2);
    expect(page2.events.map((e) => e.eventId)).toEqual(['ev-2', 'ev-1']);
    expect(page2.nextCursor).toBeNull();
  });

  it('history trims beyond the cap, oldest first, keeping progress intact', async () => {
    const factory = new IDBFactory();
    const capped = new UserDataStore({ factory, now: () => Date.now(), historyMaxEvents: 20 });
    await capped.init('acc1');
    await capped.putProgress(PROGRESS);
    for (let n = 1; n <= 25; n += 1) {
      await capped.addHistory(histEvent(n, { startedAt: 1000 * n }));
    }
    const events = await readAll<HistoryEvent>(capped.database, 'history');
    expect(events).toHaveLength(20);
    // Oldest dropped, newest kept.
    expect(events.some((e) => e.eventId === 'ev-1')).toBe(false);
    expect(events.some((e) => e.eventId === 'ev-5')).toBe(false);
    expect(events.some((e) => e.eventId === 'ev-25')).toBe(true);
    // Aggregates (progress) survive the trim.
    expect(await readAll(capped.database, 'progress')).toEqual([PROGRESS]);
  });
});

// ---- write-time profile epoch stamping (CodeRabbit Major, PR #41) ----
//
// Spec: «локальные записи progress и history несут epoch профиля, под которым
// записаны (локальная запись - текущий известный epoch)». putProgress and
// addHistory stamp the profile's locally known epoch at WRITE time when the
// caller omits dataEpoch; an explicitly supplied epoch always wins. Delayed
// stamping stays reserved for profiles whose epoch is not confirmed yet
// (offline creation / mapping confirmation) - the push queue must never
// rebase an activity onto a newer epoch later (recovery risk).

function withoutEpoch<T extends { dataEpoch?: string }>(value: T): T {
  const copy = { ...value };
  delete copy.dataEpoch;
  return copy;
}

describe('UserDataStore (write-time profile epoch stamping)', () => {
  let factory: IDBFactory;
  let store: UserDataStore;

  beforeEach(async () => {
    factory = new IDBFactory();
    let seq = 0;
    store = new UserDataStore({ factory, now: () => (seq += 1000) });
    await store.init('acc1');
  });

  async function putProfileRow(row: Record<string, unknown>): Promise<void> {
    const tx = store.database.db.transaction('profiles', 'readwrite');
    tx.objectStore('profiles').put(row);
    await txDone(tx);
  }

  it('putProgress stamps the locally known profile epoch when dataEpoch is omitted', async () => {
    await putProfileRow({
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      createdAt: 1,
      dataEpoch: 'epoch-9',
    });

    await store.putProgress(withoutEpoch(PROGRESS));

    const rows = await readAll<Progress>(store.database, 'progress');
    expect(rows[0]?.dataEpoch).toBe('epoch-9');
    const ops = await readAll<OutboxOp>(store.database, 'outbox');
    expect(ops[0]?.profileDataEpoch).toBe('epoch-9');
    expect(ops[0]?.fields).toEqual(rows[0]);
  });

  it('putProgress preserves an explicitly supplied dataEpoch over the profile row', async () => {
    await putProfileRow({
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      createdAt: 1,
      dataEpoch: 'epoch-9',
    });

    await store.putProgress(PROGRESS); // explicit epoch-1 wins

    const rows = await readAll<Progress>(store.database, 'progress');
    expect(rows).toEqual([PROGRESS]);
    const ops = await readAll<OutboxOp>(store.database, 'outbox');
    expect(ops[0]?.profileDataEpoch).toBe('epoch-1');
  });

  it('putProgress keeps the record and op epoch-less while the profile epoch is unconfirmed', async () => {
    await putProfileRow({
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      createdAt: 1,
      // dataEpoch has not arrived (offline-created profile)
    });

    await store.putProgress(withoutEpoch(PROGRESS));

    const rows = await readAll<Progress>(store.database, 'progress');
    expect(rows[0]?.dataEpoch).toBeUndefined();
    const ops = await readAll<OutboxOp>(store.database, 'outbox');
    expect(ops[0]?.profileDataEpoch).toBeUndefined(); // delayed stamping owns it
  });

  it('addHistory stamps the locally known profile epoch when dataEpoch is omitted', async () => {
    await putProfileRow({
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      createdAt: 1,
      dataEpoch: 'epoch-9',
    });

    await store.addHistory(withoutEpoch(histEvent(1)));

    const rows = await readAll<HistoryEvent>(store.database, 'history');
    expect(rows[0]?.dataEpoch).toBe('epoch-9');
    const ops = await readAll<OutboxOp>(store.database, 'outbox');
    expect(ops[0]?.profileDataEpoch).toBe('epoch-9');
    expect(ops[0]?.fields).toEqual(rows[0]);
  });

  it('addHistory preserves an explicitly supplied dataEpoch over the profile row', async () => {
    await putProfileRow({
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      createdAt: 1,
      dataEpoch: 'epoch-9',
    });

    await store.addHistory(histEvent(1)); // explicit epoch-1 wins

    const rows = await readAll<HistoryEvent>(store.database, 'history');
    expect(rows).toEqual([histEvent(1)]);
    const ops = await readAll<OutboxOp>(store.database, 'outbox');
    expect(ops[0]?.profileDataEpoch).toBe('epoch-1');
  });

  it('addHistory keeps the event and op epoch-less while the profile epoch is unconfirmed', async () => {
    await putProfileRow({
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      createdAt: 1,
      // dataEpoch has not arrived
    });

    await store.addHistory(withoutEpoch(histEvent(1)));

    const rows = await readAll<HistoryEvent>(store.database, 'history');
    expect(rows[0]?.dataEpoch).toBeUndefined();
    const ops = await readAll<OutboxOp>(store.database, 'outbox');
    expect(ops[0]?.profileDataEpoch).toBeUndefined();
  });
});

// ---- rule-16 tombstone cleanup (CodeRabbit Minor, PR #41) ----
//
// After a pull run CONFIRMS a profile is terminally deleted, its pre-pull
// progress/history ops are removed from the outbox (the profile is gone; its
// unsynced data is never revived). Ops written after the pull started and
// ops of other entities/profiles stay; a restored (revived / wipe-marker)
// profile keeps everything for the explicit keep/discard choice.

describe('UserDataStore (rule-16 tombstone cleanup)', () => {
  let store: UserDataStore;

  beforeEach(async () => {
    store = new UserDataStore({ factory: new IDBFactory(), now: () => 1 });
    await store.init('acc1');
  });

  async function putOutboxOp(row: Record<string, unknown>): Promise<void> {
    const tx = store.database.db.transaction('outbox', 'readwrite');
    tx.objectStore('outbox').put(row);
    await txDone(tx);
  }

  async function putProfile(row: Record<string, unknown>): Promise<void> {
    const tx = store.database.db.transaction('profiles', 'readwrite');
    tx.objectStore('profiles').put(row);
    await txDone(tx);
  }

  it('deleteProfileOpsForConfirmedDeletion removes only pre-threshold progress/history ops of the profile', async () => {
    await store.enqueue({ entity: 'progress', entityKey: 'k1', fields: { profileId: 'p1' } }); // queueOrder 1
    await store.enqueue({ entity: 'history', entityKey: 'ev-1', fields: { profileId: 'p1' } }); // queueOrder 2
    await store.enqueue({ entity: 'progress', entityKey: 'k2', fields: { profileId: 'p2' } }); // queueOrder 3
    await store.enqueue({ entity: 'watchlist', entityKey: 'w1', fields: { profileId: 'p1' } }); // queueOrder 4
    await putOutboxOp({
      opId: 'op-late',
      entity: 'progress',
      entityKey: 'k3',
      fields: { profileId: 'p1' },
      queueOrder: 99, // written after the pull started: kept
      createdAt: 1,
    });

    const removed = await store.deleteProfileOpsForConfirmedDeletion('p1', 5);

    expect(removed).toBe(2);
    const ops = await readAll<OutboxOp>(store.database, 'outbox');
    // readAll returns primary-key (UUID opId) order - not queue order; sort
    // before comparing (CodeRabbit Major, PR #41).
    expect(ops.map((op) => op.queueOrder).sort((a, b) => a - b)).toEqual([3, 4, 99]);
  });

  it('deleteProfileOpsForConfirmedDeletion keeps every op when the profile is alive', async () => {
    await store.enqueue({ entity: 'progress', entityKey: 'k1', fields: { profileId: 'p1' } });
    await putProfile({
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      createdAt: 1,
      dataEpoch: 'epoch-2',
    });

    // The liveness recheck runs INSIDE the cleanup transaction: a profile
    // revived between an earlier check and the cleanup keeps its ops.
    const removed = await store.deleteProfileOpsForConfirmedDeletion('p1', 5);

    expect(removed).toBe(0);
    expect(await readAll<OutboxOp>(store.database, 'outbox')).toHaveLength(1);
  });

  it('isProfileDeleted distinguishes missing, tombstone, and live rows', async () => {
    expect(await store.isProfileDeleted('p-missing')).toBe(true); // never seen locally

    await putProfile({
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      createdAt: 1,
      deleted: true,
    });
    expect(await store.isProfileDeleted('p1')).toBe(true); // tombstone

    await putProfile({
      profileId: 'p2',
      kind: 'adult',
      name: 'P2',
      familyVisible: true,
      createdAt: 1,
      dataEpoch: 'epoch-2',
    });
    expect(await store.isProfileDeleted('p2')).toBe(false); // live (restore flow keeps ops)
  });

  it('merge: the same tombstone seq keeps the first boundary; a new seq is a new candidate', async () => {
    await withTx(store, 'meta', (tx) =>
      mergePendingTombstoneCleanupInTx(tx, [{ profileId: 'p1', tombstoneSeq: 7 }], [], 1),
    );

    // An overlapping run re-delivers the SAME tombstone (seq 7) with a LATER
    // counter: the persisted boundary wins (CodeRabbit Major, PR #41 round 8);
    // p2 is new and takes the supplied counter.
    await withTx(store, 'meta', (tx) =>
      mergePendingTombstoneCleanupInTx(
        tx,
        [{ profileId: 'p1', tombstoneSeq: 7 }, { profileId: 'p2', tombstoneSeq: 9 }],
        [],
        5,
      ),
    );

    expect((await store.getPendingTombstoneCleanup())?.candidates).toEqual({
      p1: { boundary: 1, tombstoneSeq: 7 },
      p2: { boundary: 5, tombstoneSeq: 9 },
    });

    // A DIFFERENT seq for p1 (revive -> re-tombstone) is a NEW candidate and
    // replaces the identity with the new delivery's boundary (CodeRabbit
    // follow-up, PR #41 round 9).
    await withTx(store, 'meta', (tx) =>
      mergePendingTombstoneCleanupInTx(tx, [{ profileId: 'p1', tombstoneSeq: 12 }], [], 6),
    );

    expect((await store.getPendingTombstoneCleanup())?.candidates['p1']).toEqual({
      boundary: 6,
      tombstoneSeq: 12,
    });
  });

  it('identity-verified acknowledgement removes only the exact candidate', async () => {
    await withTx(store, 'meta', (tx) =>
      mergePendingTombstoneCleanupInTx(
        tx,
        [{ profileId: 'p1', tombstoneSeq: 7 }, { profileId: 'p2', tombstoneSeq: 8 }],
        [],
        1,
      ),
    );

    // A completing run acknowledges ONLY the identity it processed (CodeRabbit
    // Minor + follow-up, PR #41 round 9): another run's candidate survives,
    // staying retryable.
    await store.removePendingTombstoneCandidate('p1', { boundary: 1, tombstoneSeq: 7 });
    expect((await store.getPendingTombstoneCleanup())?.candidates).toEqual({
      p2: { boundary: 1, tombstoneSeq: 8 },
    });

    // Same boundary but a DIFFERENT tombstone seq: two tombstones of one
    // profile can share a boundary - equality alone is NOT identity.
    await store.removePendingTombstoneCandidate('p2', { boundary: 1, tombstoneSeq: 7 });
    expect((await store.getPendingTombstoneCleanup())?.candidates).toEqual({
      p2: { boundary: 1, tombstoneSeq: 8 },
    });

    await store.removePendingTombstoneCandidate('p2', { boundary: 1, tombstoneSeq: 8 });
    expect(await store.getPendingTombstoneCleanup()).toBeUndefined(); // row deleted when empty
  });

  it('confirmed-deletion cleanup verifies identity BEFORE deleting ops and acks in the SAME transaction', async () => {
    // Matching identity: cleanup + acknowledgement are ONE transaction
    // (CodeRabbit Minor + follow-up, PR #41 round 9).
    await putProfile({
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      createdAt: 1,
      deleted: true,
    });
    await store.enqueue({ entity: 'progress', entityKey: 'k1', fields: { profileId: 'p1' } }); // queueOrder 1
    await withTx(store, 'meta', (tx) =>
      mergePendingTombstoneCleanupInTx(tx, [{ profileId: 'p1', tombstoneSeq: 7 }], [], 1),
    );

    expect(
      await store.deleteProfileOpsForConfirmedDeletion('p1', 1, { boundary: 1, tombstoneSeq: 7 }),
    ).toBe(1);
    expect(await store.getPendingTombstoneCleanup()).toBeUndefined();

    // Mismatched identity (same boundary, NEWER stored seq): the stale run
    // deletes NOTHING and acknowledges NOTHING - the newer candidate keeps its
    // ops and stays retryable (boundary equality alone is not identity).
    await putProfile({
      profileId: 'p2',
      kind: 'adult',
      name: 'P2',
      familyVisible: true,
      createdAt: 1,
      deleted: true,
    });
    await store.enqueue({ entity: 'progress', entityKey: 'k2', fields: { profileId: 'p2' } }); // queueOrder 2
    await withTx(store, 'meta', (tx) =>
      mergePendingTombstoneCleanupInTx(tx, [{ profileId: 'p2', tombstoneSeq: 9 }], [], 2),
    );

    expect(
      await store.deleteProfileOpsForConfirmedDeletion('p2', 2, { boundary: 2, tombstoneSeq: 8 }),
    ).toBe(0);
    expect((await store.getPendingTombstoneCleanup())?.candidates).toEqual({
      p2: { boundary: 2, tombstoneSeq: 9 },
    });
    expect(await readAll<OutboxOp>(store.database, 'outbox')).toHaveLength(1); // p2's op untouched
  });

  it('recordAppliedWipeEpochsInTx records every profile of one page in one write', async () => {
    // CodeRabbit Minor, PR #41 round 9: per-profile calls raced (all reads
    // queued before the first write) and the last put dropped the earlier
    // profile's epoch. ONE read-modify-write records all entries.
    await withTx(store, 'meta', (tx) =>
      recordAppliedWipeEpochsInTx(tx, [
        { profileId: 'p1', epoch: '2' },
        { profileId: 'p2', epoch: '3' },
      ]),
    );

    expect((await store.getSyncState()).appliedWipeEpochs).toEqual({ p1: '2', p2: '3' });
  });
});

describe('UserDataStore entity ids (ADR-030 D4.1, phase 1 Task 2)', () => {
  const UUID7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  it('nextEntityId returns the injected uuidProvider value', () => {
    const store = new UserDataStore({
      factory: new IDBFactory(),
      uuidProvider: () => 'fixed-v7',
    });
    expect(store.nextEntityId()).toBe('fixed-v7');
  });

  it('default entity ids are UUIDv7', () => {
    const store = new UserDataStore({ factory: new IDBFactory() });
    expect(store.nextEntityId()).toMatch(UUID7_RE);
  });

  it('default entity ids fail closed without a CSPRNG', async () => {
    // defaultUuid7() memoizes its generator, so a fresh module registry is
    // required to observe the fail-closed path after another test cached it.
    vi.resetModules();
    vi.stubGlobal('crypto', undefined);
    try {
      const mod = await import('./store.js');
      const store = new mod.UserDataStore({ factory: new IDBFactory() });
      try {
        store.nextEntityId();
        throw new Error('expected nextEntityId to throw');
      } catch (e) {
        expect((e as Error).name).toBe('UserDataError');
        expect((e as { code?: string }).code).toBe('INVALID_INPUT');
      }
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it('entity ids never use Math.random', () => {
    const spy = vi.spyOn(Math, 'random').mockImplementation(() => {
      throw new Error('Math.random must not be used');
    });
    try {
      const store = new UserDataStore({ factory: new IDBFactory() });
      expect(store.nextEntityId()).toMatch(UUID7_RE);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('device UUID (ADR-030 D3.1, phase 1 Task 3)', () => {
  const UUID7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  it('ensureDeviceId generates a v7 id, persists it and is idempotent', async () => {
    const factory = new IDBFactory();
    const store = new UserDataStore({ factory });
    await store.init('acc1');
    const first = await store.ensureDeviceId();
    expect(first).toMatch(UUID7_RE);
    expect(await store.ensureDeviceId()).toBe(first);
    const reopened = new UserDataStore({ factory });
    await reopened.init('acc1');
    expect(await reopened.ensureDeviceId()).toBe(first);
  });

  it('ensureDeviceId fails closed without a CSPRNG and writes nothing to meta', async () => {
    // Fresh module registry: defaultUuid7() memoizes its generator (see Task 2 tests).
    vi.resetModules();
    vi.stubGlobal('crypto', undefined);
    try {
      const mod = await import('./store.js');
      const store = new mod.UserDataStore({ factory: new IDBFactory() });
      await store.init('acc1');
      await store.ensureDeviceId().then(
        () => {
          throw new Error('expected ensureDeviceId to reject');
        },
        (e: unknown) => {
          expect((e as Error).name).toBe('UserDataError');
          expect((e as { code?: string }).code).toBe('INVALID_INPUT');
        },
      );
      const metaRows = await readAll<{ key: string; value: unknown }>(store.database, 'meta');
      expect(metaRows.some((r) => r.key === 'deviceId')).toBe(false);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it('device id never leaves the device: meta is not part of the export bundle', async () => {
    const factory = new IDBFactory();
    const store = new UserDataStore({ factory });
    await store.init('acc1');
    const deviceId = await store.ensureDeviceId();
    const bundle = await store.exportAll();
    expect(Object.keys(bundle.stores)).not.toContain('meta');
    expect(JSON.stringify(bundle)).not.toContain(deviceId);
  });
});

describe('UserDataStore (kept-activity epoch comparison, ADR-030 slice 2)', () => {
  let store: UserDataStore;

  beforeEach(async () => {
    store = new UserDataStore({
      factory: new IDBFactory(),
      now: () => 1,
      randomId: (() => {
        let n = 0;
        return () => `op-${(n += 1)}`;
      })(),
    });
    await store.init('acc1');
  });

  async function putProfileRow(row: Record<string, unknown>): Promise<void> {
    const tx = store.database.db.transaction('profiles', 'readwrite');
    tx.objectStore('profiles').put(row);
    await txDone(tx);
  }

  it('keep preserves a row whose NEWER epoch is a long decimal string above 2^53 (2^53+1)', async () => {
    // ADR-030 slice 2: epochs are compared as decimal STRINGS (production
    // code forbids big-integer types). Row epoch 2^53+1 vs approved epoch
    // 2^53: 2^53+1 is above 2^53 and NOT representable as a double, yet the
    // comparison must still order NUMERICALLY: the newer server version is
    // never overwritten by the kept offline value (skip condition row >= epoch).
    await putProfileRow({
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      createdAt: 1,
      dataEpoch: '9007199254740992', // 2^53: the approved epoch
    });
    await store.putProgress({
      ...PROGRESS,
      positionMs: 99,
      dataEpoch: '9007199254740993', // 2^53+1, not representable as a double: the server version
    });

    await store.resolveHeldOp('op-1', 'keep');

    const rows = await readAll<Progress>(store.database, 'progress');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.positionMs).toBe(99); // untouched: never overwritten
    expect(rows[0]!.dataEpoch).toBe('9007199254740993'); // newer epoch kept
    const ops = await readAll<OutboxOp>(store.database, 'outbox');
    expect(ops[0]?.userSavedEpoch).toBe('9007199254740992'); // approval binds E
  });
});

// ---------- ADR-039: delete-ops and tombstone filtering ----------

describe('UserDataStore (ADR-039 delete-ops)', () => {
  let store: UserDataStore;

  beforeEach(async () => {
    const factory = new IDBFactory();
    let seq = 0;
    store = new UserDataStore({ factory, now: () => (seq += 1000) });
    await store.init('acc1');
  });

  it('listWatchlist reads ADR-039 status/updatedAt and defaults legacy rows', async () => {
    await putRaw(store.database, 'watchlist', {
      profileId: 'p1', mediaType: 'movie', tmdbId: 1, addedAt: 1000,
    });
    await putRaw(store.database, 'watchlist', {
      profileId: 'p1', mediaType: 'movie', tmdbId: 2, addedAt: 1500,
      status: 'watching', updatedAt: 2000,
    });
    await putRaw(store.database, 'watchlist', {
      profileId: 'p1', mediaType: 'movie', tmdbId: 3, addedAt: 3000,
      status: 'watched', updatedAt: 3000, deleted: true,
    });

    expect(await store.listWatchlist('p1')).toEqual([
      {
        profileId: 'p1', mediaType: 'movie', tmdbId: 2, addedAt: 1500,
        status: 'watching', updatedAt: 2000,
      },
      {
        profileId: 'p1', mediaType: 'movie', tmdbId: 1, addedAt: 1000,
        status: 'added', updatedAt: 1000,
      },
    ]);
  });

  it('deleteHistory stores a tombstone and queues the canonical delete-op', async () => {
    const event = histEvent(1, { deviceName: 'Phone' });
    await store.addHistory(event);
    await store.deleteHistory('ev-1', { opId: 'del-h' });

    const rows = await readAll<HistoryEvent>(store.database, 'history');
    expect(rows).toEqual([{ ...event, deleted: true }]);
    const ops = await readAll<OutboxOp>(store.database, 'outbox');
    const del = ops.find((op) => op.opId === 'del-h');
    expect(del?.entity).toBe('history');
    expect(del?.entityKey).toBe('ev-1');
    expect(del?.deleted).toBe(true);
    expect(del?.intent).toBeUndefined();
    expect(del?.revive).toBeUndefined();
    expect(del?.profileDataEpoch).toBe('epoch-1');
    expect(del?.fields).toEqual({ ...event, deleted: true });
    expect((await store.listHistory(0, 10)).events).toEqual([]);

    // Already tombstoned: no duplicate delete-op.
    await store.deleteHistory('ev-1');
    expect(await readAll<OutboxOp>(store.database, 'outbox')).toHaveLength(2);
    // Missing rows cannot form a canonical delete-op.
    await expect(store.deleteHistory('missing')).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
  });

  it('deleteProgress hides the row in Continue and an LWW write revives it', async () => {
    await store.putProgress(progressOver({ tmdbId: 7, durationMs: 100000, positionMs: 50000 }));
    const key = {
      profileId: 'p1',
      mediaType: 'movie' as const,
      tmdbId: 7,
      season: 0,
      episode: 0,
    };
    await store.deleteProgress(key, { opId: 'del-p' });

    const rows = await readAll<Progress>(store.database, 'progress');
    expect(rows).toEqual([
      { ...PROGRESS, tmdbId: 7, durationMs: 100000, positionMs: 50000, deleted: true },
    ]);
    const ops = await readAll<OutboxOp>(store.database, 'outbox');
    const del = ops.find((op) => op.opId === 'del-p');
    expect(del?.entity).toBe('progress');
    expect(del?.entityKey).toBe(JSON.stringify(['p1', 'movie', 7, 0, 0]));
    expect(del?.deleted).toBe(true);
    expect(del?.intent).toBeUndefined();
    expect(del?.revive).toBeUndefined();
    expect(del?.profileDataEpoch).toBe('epoch-1');
    expect(del?.fields).toEqual({
      ...PROGRESS,
      tmdbId: 7,
      durationMs: 100000,
      positionMs: 50000,
      deleted: true,
    });
    expect(await store.listContinueWatching(10)).toEqual([]);

    // ADR-039 7.4: a normal progress write clears the tombstone by LWW.
    await store.putProgress(
      progressOver({ tmdbId: 7, durationMs: 100000, positionMs: 70000 }),
    );
    const revived = await readAll<Progress>(store.database, 'progress');
    expect(revived[0]?.deleted).toBeUndefined();
    expect(revived[0]?.positionMs).toBe(70000);
    const after = await readAll<OutboxOp>(store.database, 'outbox');
    expect(after).toHaveLength(3);
    const reviveOp = after.find(
      (op) => op.opId !== 'del-p' && op.fields['positionMs'] === 70000,
    );
    expect(reviveOp?.deleted).toBeUndefined();
    expect(reviveOp?.fields['deleted']).toBeUndefined();
    expect((await store.listContinueWatching(10)).map((p) => p.tmdbId)).toEqual([7]);
  });

  it('deleteProgress is idempotent and rejects missing or family rows', async () => {
    await store.putProgress(progressOver({ tmdbId: 8 }));
    const key = {
      profileId: 'p1',
      mediaType: 'movie' as const,
      tmdbId: 8,
      season: 0,
      episode: 0,
    };
    await store.deleteProgress(key);
    const before = await readAll<OutboxOp>(store.database, 'outbox');
    await store.deleteProgress(key);
    expect(await readAll<OutboxOp>(store.database, 'outbox')).toHaveLength(before.length);
    await expect(store.deleteProgress({ ...key, tmdbId: 999 })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    await expect(
      store.deleteProgress({ ...key, profileId: '00000000-0000-0000-0000-000000000001' }),
    ).rejects.toMatchObject({ code: 'PROFILE_FAMILY_READONLY' });
  });

  it('delete-op falls back to the profile dataEpoch when the row has none', async () => {
    await putRaw(store.database, 'profiles', {
      profileId: 'p1', kind: 'adult', name: 'P', familyVisible: true,
      createdAt: 1, dataEpoch: 'epoch-9',
    });
    await putRaw(store.database, 'progress', {
      profileId: 'p1', mediaType: 'movie', tmdbId: 5, season: 0, episode: 0,
      positionMs: 50000, durationMs: 100000, completed: false, updatedAt: 1,
    });
    await store.deleteProgress(
      { profileId: 'p1', mediaType: 'movie', tmdbId: 5, season: 0, episode: 0 },
      { opId: 'del-fb' },
    );
    const ops = await readAll<OutboxOp>(store.database, 'outbox');
    expect(ops.find((op) => op.opId === 'del-fb')?.profileDataEpoch).toBe('epoch-9');
  });

  it('clearHistory tombstones only live history/progress rows of one profile', async () => {
    await store.addHistory(histEvent(1)); // p1 live
    await store.addHistory(histEvent(2)); // p1, tombstoned before clear
    await store.addHistory(histEvent(3, { profileId: 'p2' })); // p2 live
    await store.putProgress(
      progressOver({ tmdbId: 1, durationMs: 100000, positionMs: 50000 }),
    ); // p1 live
    await store.putProgress(
      progressOver({ tmdbId: 2, durationMs: 100000, positionMs: 50000 }),
    ); // p1, tombstoned before clear
    await store.putProgress(
      progressOver({ profileId: 'p2', tmdbId: 3, durationMs: 100000, positionMs: 50000 }),
    ); // p2 live
    await store.deleteHistory('ev-2');
    await store.deleteProgress({
      profileId: 'p1',
      mediaType: 'movie',
      tmdbId: 2,
      season: 0,
      episode: 0,
    });
    const before = await readAll<OutboxOp>(store.database, 'outbox');
    const beforeIds = new Set(before.map((op) => op.opId));

    await store.clearHistory('p1');

    const history = await readAll<HistoryEvent>(store.database, 'history');
    expect(history.find((e) => e.eventId === 'ev-1')?.deleted).toBe(true);
    expect(history.find((e) => e.eventId === 'ev-2')?.deleted).toBe(true);
    expect(history.find((e) => e.eventId === 'ev-3')?.deleted).toBeUndefined();
    const progress = await readAll<Progress>(store.database, 'progress');
    expect(progress.find((p) => p.profileId === 'p1' && p.tmdbId === 1)?.deleted).toBe(true);
    expect(progress.find((p) => p.profileId === 'p1' && p.tmdbId === 2)?.deleted).toBe(true);
    expect(progress.find((p) => p.profileId === 'p2' && p.tmdbId === 3)?.deleted).toBeUndefined();

    const after = await readAll<OutboxOp>(store.database, 'outbox');
    const added = after.filter((op) => !beforeIds.has(op.opId));
    expect(added).toHaveLength(2);
    expect(added.map((op) => op.entity).sort()).toEqual(['history', 'progress']);
    for (const op of added) {
      expect(op.deleted).toBe(true);
      expect(op.fields['deleted']).toBe(true);
      expect(op.intent).toBeUndefined();
      expect(op.revive).toBeUndefined();
    }
    expect(added.find((op) => op.entity === 'history')?.entityKey).toBe('ev-1');
    expect(added.find((op) => op.entity === 'progress')?.entityKey).toBe(
      JSON.stringify(['p1', 'movie', 1, 0, 0]),
    );

    // Reads hide the new tombstones; p2 is untouched.
    expect(await store.listHistory(0, 10, { profileId: 'p1' })).toEqual({
      events: [],
      nextCursor: null,
    });
    expect(
      (await store.listHistory(0, 10, { profileId: 'p2' })).events.map((e) => e.eventId),
    ).toEqual(['ev-3']);
    expect(await store.listContinueWatching(10, { profileId: 'p1' })).toEqual([]);
    expect(
      (await store.listContinueWatching(10, { profileId: 'p2' })).map((p) => p.tmdbId),
    ).toEqual([3]);
    await expect(
      store.clearHistory('00000000-0000-0000-0000-000000000001'),
    ).rejects.toMatchObject({ code: 'PROFILE_FAMILY_READONLY' });
  });

  it('putWatchlist adds a row with ADR-039 defaults and queues the op', async () => {
    await store.putWatchlist(
      { profileId: 'p1', mediaType: 'movie', tmdbId: 10, addedAt: 1000 },
      { opId: 'wl-add' },
    );

    const expected: WatchlistItem = {
      profileId: 'p1',
      mediaType: 'movie',
      tmdbId: 10,
      addedAt: 1000,
      status: 'added',
      updatedAt: 1000,
    };
    expect(await readAll<WatchlistItem>(store.database, 'watchlist')).toEqual([expected]);
    const ops = await readAll<OutboxOp>(store.database, 'outbox');
    const op = ops.find((o) => o.opId === 'wl-add');
    expect(op?.entity).toBe('watchlist');
    expect(op?.entityKey).toBe(JSON.stringify(['p1', 'movie', 10]));
    expect(op?.fields).toEqual(expected);
    expect(op?.deleted).toBeUndefined();
    expect(op?.revive).toBeUndefined();
    expect(op?.intent).toBeUndefined();
    expect(op?.queueOrder).toBeGreaterThan(0);
  });

  it('putWatchlist defaults addedAt/updatedAt from the clock when omitted', async () => {
    await store.putWatchlist({ profileId: 'p1', mediaType: 'tv', tmdbId: 11 });
    const rows = await readAll<WatchlistItem>(store.database, 'watchlist');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.addedAt).toBeGreaterThan(0);
    expect(rows[0]!.updatedAt).toBe(rows[0]!.addedAt);
    expect(rows[0]!.status).toBe('added');
  });

  it('putWatchlist partial update keeps omitted addedAt/status/updatedAt', async () => {
    await store.putWatchlist({
      profileId: 'p1', mediaType: 'movie', tmdbId: 12, addedAt: 1000,
      status: 'watching', updatedAt: 2000,
    });
    await store.putWatchlist(
      { profileId: 'p1', mediaType: 'movie', tmdbId: 12, status: 'watched' },
      { opId: 'wl-status' },
    );
    expect(await store.listWatchlist('p1')).toEqual([
      {
        profileId: 'p1', mediaType: 'movie', tmdbId: 12,
        addedAt: 1000, status: 'watched', updatedAt: 2000,
      },
    ]);
    await store.putWatchlist({
      profileId: 'p1', mediaType: 'movie', tmdbId: 12, updatedAt: 3000,
    });
    const rows = await readAll<WatchlistItem>(store.database, 'watchlist');
    expect(rows).toEqual([
      {
        profileId: 'p1', mediaType: 'movie', tmdbId: 12,
        addedAt: 1000, status: 'watched', updatedAt: 3000,
      },
    ]);
    const ops = await readAll<OutboxOp>(store.database, 'outbox');
    expect(ops.find((o) => o.opId === 'wl-status')?.fields).toEqual({
      profileId: 'p1', mediaType: 'movie', tmdbId: 12,
      addedAt: 1000, status: 'watched', updatedAt: 2000,
    });
  });

  it('putWatchlist binds baseSeq on a live row with stored seq', async () => {
    await putRaw(store.database, 'watchlist', {
      profileId: 'p1', mediaType: 'movie', tmdbId: 16, addedAt: 1000,
      status: 'watching', updatedAt: 2000, seq: 55,
    });
    await store.putWatchlist(
      { profileId: 'p1', mediaType: 'movie', tmdbId: 16, status: 'watched' },
      { opId: 'wl-live-seq' },
    );
    const op = (await readAll<OutboxOp>(store.database, 'outbox'))
      .find((o) => o.opId === 'wl-live-seq');
    expect(op?.baseSeq).toBe(55);
    expect(op?.fields).toMatchObject({
      profileId: 'p1', mediaType: 'movie', tmdbId: 16,
      addedAt: 1000, status: 'watched', updatedAt: 2000,
    });
  });

  it('putWatchlist coalesces pending edits to a confirmed row', async () => {
    await putRaw(store.database, 'watchlist', {
      profileId: 'p1', mediaType: 'movie', tmdbId: 17, addedAt: 1000,
      status: 'added', updatedAt: 1000, seq: 88,
    });
    await store.putWatchlist(
      { profileId: 'p1', mediaType: 'movie', tmdbId: 17, status: 'watching', updatedAt: 2000 },
      { opId: 'wl-edit-1' },
    );
    await store.putWatchlist(
      { profileId: 'p1', mediaType: 'movie', tmdbId: 17, status: 'watched', updatedAt: 3000 },
      { opId: 'wl-edit-2' },
    );
    const ops = await readAll<OutboxOp>(store.database, 'outbox');
    expect(ops).toHaveLength(1);
    expect(ops[0]!.opId).toBe('wl-edit-1');
    expect(ops[0]!.baseSeq).toBe(88);
    expect(ops[0]!.fields).toEqual({
      profileId: 'p1', mediaType: 'movie', tmdbId: 17,
      addedAt: 1000, status: 'watched', updatedAt: 3000,
    });
    expect(await store.listWatchlist('p1')).toEqual([
      {
        profileId: 'p1', mediaType: 'movie', tmdbId: 17,
        addedAt: 1000, status: 'watched', updatedAt: 3000,
      },
    ]);
  });

  it('putWatchlist normalizes a legacy live row on partial update', async () => {
    await putRaw(store.database, 'watchlist', {
      profileId: 'p1', mediaType: 'movie', tmdbId: 13, addedAt: 1500,
    });
    await store.putWatchlist({ profileId: 'p1', mediaType: 'movie', tmdbId: 13, status: 'watching' });
    const rows = await readAll<WatchlistItem>(store.database, 'watchlist');
    expect(rows).toEqual([
      {
        profileId: 'p1', mediaType: 'movie', tmdbId: 13,
        addedAt: 1500, status: 'watching', updatedAt: 1500,
      },
    ]);
  });

  it('putWatchlist revives a tombstone, always resets status to added and keeps updatedAt from input', async () => {
    await putRaw(store.database, 'watchlist', {
      profileId: 'p1', mediaType: 'movie', tmdbId: 14, addedAt: 1000,
      status: 'watched', updatedAt: 2000, deleted: true, seq: 77,
    });
    // A tombstone update without revive is rejected and writes nothing.
    await expect(
      store.putWatchlist({ profileId: 'p1', mediaType: 'movie', tmdbId: 14, status: 'watching' }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(await readAll<OutboxOp>(store.database, 'outbox')).toEqual([]);
    expect(await store.listWatchlist('p1')).toEqual([]);

    // Revive ignores the supplied status and resets it to 'added'.
    await store.putWatchlist(
      {
        profileId: 'p1', mediaType: 'movie', tmdbId: 14, addedAt: 5000,
        status: 'watching', updatedAt: 6000,
      },
      { opId: 'wl-revive', revive: true },
    );
    const expected: WatchlistItem = {
      profileId: 'p1', mediaType: 'movie', tmdbId: 14,
      addedAt: 5000, status: 'added', updatedAt: 6000,
    };
    const rows = await readAll<WatchlistItem>(store.database, 'watchlist');
    expect(rows).toEqual([expected]);
    expect(rows[0]!.deleted).toBeUndefined();
    const op = (await readAll<OutboxOp>(store.database, 'outbox')).find((o) => o.opId === 'wl-revive');
    expect(op?.revive).toBe(true);
    expect(op?.intent).toBe('add');
    expect(op?.baseSeq).toBe(77);
    expect(op?.deleted).toBeUndefined();
    expect(op?.fields).toEqual(expected);
    expect(await store.listWatchlist('p1')).toEqual([expected]);

    // Revive without updatedAt falls back to the op's addedAt.
    await putRaw(store.database, 'watchlist', {
      profileId: 'p1', mediaType: 'movie', tmdbId: 15, addedAt: 1000,
      status: 'watched', updatedAt: 2000, deleted: true,
    });
    await store.putWatchlist(
      { profileId: 'p1', mediaType: 'movie', tmdbId: 15, addedAt: 7000 },
      { revive: true },
    );
    const revived = (await readAll<WatchlistItem>(store.database, 'watchlist'))
      .find((w) => w.tmdbId === 15);
    expect(revived).toEqual({
      profileId: 'p1', mediaType: 'movie', tmdbId: 15,
      addedAt: 7000, status: 'added', updatedAt: 7000,
    });
  });

  it('addHistory normalizes deviceName: trims Unicode spaces and applies NFC', async () => {
    await store.addHistory(
      histEvent(1, { deviceName: '\u00A0\u3000 Cafe\u0301  TV \u{1F3AC} \t' }),
    );
    const expected = 'Café  TV 🎬';
    expect(expected).toBe(expected.normalize('NFC'));
    const rows = await readAll<HistoryEvent>(store.database, 'history');
    expect(rows[0]!.deviceName).toBe(expected);
    const op = (await readAll<OutboxOp>(store.database, 'outbox'))[0]!;
    expect(op.fields['deviceName']).toBe(expected);
  });

  it('addHistory drops empty, whitespace-only and null deviceName', async () => {
    for (const [i, value] of (['', '   \u00A0\u3000', null] as const).entries()) {
      await store.addHistory(histEvent(i + 1, { deviceName: value }));
    }
    const rows = await readAll<HistoryEvent>(store.database, 'history');
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect('deviceName' in row).toBe(false);
    }
    const ops = await readAll<OutboxOp>(store.database, 'outbox');
    for (const op of ops) {
      expect('deviceName' in op.fields).toBe(false);
    }
  });

  it('addHistory counts deviceName in runes and rejects control characters', async () => {
    const hundred = '🎬'.repeat(100);
    await store.addHistory(histEvent(1, { deviceName: `  ${hundred}  ` }));
    const rows = await readAll<HistoryEvent>(store.database, 'history');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.deviceName).toBe(hundred);

    const invalid = [
      '🎬'.repeat(101),
      'x'.repeat(101),
      'TV\u0007One',
      'TV\nOne',
      'TV\u007F',
      'TV\u0085One',
    ];
    for (const [i, deviceName] of invalid.entries()) {
      await expect(
        store.addHistory(histEvent(i + 2, { deviceName })),
      ).rejects.toMatchObject({ code: 'DEVICE_NAME_INVALID' });
    }
    expect(await readAll<HistoryEvent>(store.database, 'history')).toHaveLength(1);
    expect(await readAll<OutboxOp>(store.database, 'outbox')).toHaveLength(1);
  });

  it('putWatchlist rejects invalid input and the family profile', async () => {
    await expect(
      store.putWatchlist({ profileId: 'p1', mediaType: 'movie', tmdbId: 1, status: 'bad' as never }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      store.putWatchlist({ profileId: 'p1', mediaType: 'movie', tmdbId: 1, updatedAt: 0 }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      store.putWatchlist({ profileId: 'p1', mediaType: 'movie', tmdbId: 1, addedAt: 1.5 }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      store.putWatchlist({
        profileId: '00000000-0000-0000-0000-000000000001',
        mediaType: 'movie', tmdbId: 1, addedAt: 1000,
      }),
    ).rejects.toMatchObject({ code: 'PROFILE_FAMILY_READONLY' });
    expect(await readAll(store.database, 'watchlist')).toEqual([]);
    expect(await readAll(store.database, 'outbox')).toEqual([]);
  });
});
