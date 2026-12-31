/**
 * Task 3.4: sync triggers - single-flight syncOnce, periodic start/stop,
 * the online event and failure handling with retry.
 *
 * Spec authority: docs/knowledge/06-Backend/User Data and Sync.md
 * (WS /v1/events userdata.changed; the trigger list is the task brief).
 */

import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { UserDataError } from '../errors.js';
import { UserDataStore } from '../store.js';
import type { OutboxOp, PushTransportOptions, SyncApi, WatchlistItem } from '../types.js';
import { SyncEngine } from './engine.js';
import { SyncServerSim } from './simServer.testutil.js';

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

async function readAll<T>(store: UserDataStore, name: string): Promise<T[]> {
  const tx = store.database.db.transaction(name, 'readonly');
  const request = tx.objectStore(name).getAll();
  const rows = await new Promise<T[]>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result as T[]);
    request.onerror = () => reject(request.error);
  });
  return rows;
}

describe('SyncEngine (task 3.4: triggers)', () => {
  let server: SyncServerSim;
  let store: UserDataStore;
  let api: SyncApi;
  let now: number;
  let idCounter: number;

  async function setupStore(): Promise<UserDataStore> {
    const s = new UserDataStore({
      factory: new IDBFactory(),
      now: () => now,
      randomId: () => `op-${(idCounter += 1)}`,
    });
    await s.init('acc1');
    return s;
  }

  function createEngine(
    target: SyncApi = api,
    overrides: Partial<ConstructorParameters<typeof SyncEngine>[2]> = {},
  ): SyncEngine {
    return new SyncEngine(store, target, {
      deviceId: 'dev-a',
      batchSize: 50,
      backoffMs: 100,
      intervalMs: 1000,
      now: () => now, // same injectable clock as the store
      ...overrides,
    });
  }

  // fresh() re-creates the store/server per test.
  async function fresh(): Promise<void> {
    server = new SyncServerSim();
    now = 1000;
    idCounter = 0;
    store = await setupStore();
    api = {
      push: (req) => server.push(req),
      pull: (cursor, limit, generation) => server.pull(cursor, limit, generation),
      bootstrap: () => server.bootstrap(),
    };
  }

  it('syncOnce pushes pending ops, applies pulled changes and advances the cursor', async () => {
    await fresh();
    await store.enqueue({
      entity: 'watchlist',
      entityKey: watchlistKey('p1', 1),
      fields: watchlistRow('p1', 1, 10),
    });
    // Remote change committed on another device before this sync.
    await server.push({
      deviceId: 'dev-b',
      cursor: 0,
      generation: 0,
      ops: [
        {
          opId: 'seed-1',
          entity: 'watchlist',
          entityKey: watchlistKey('p1', 2),
          fields: watchlistRow('p1', 2, 20),
        },
      ],
    });

    const result = await createEngine().syncOnce('manual');

    expect(result.ok).toBe(true);
    expect(result.error).toBeNull();
    expect(result.push?.applied).toEqual(['op-1']);
    // Pull delivers the seed revision AND our own acked revision (idempotent).
    expect(result.pull?.applied).toBe(2);
    expect(result.pull?.cursor).toBe(2);
    expect(await store.getCursor()).toBe(2);
    expect(await readAll<WatchlistItem>(store, 'watchlist')).toHaveLength(2);
  });

  it('at most one parallel syncOnce: concurrent calls coalesce, the repeat is a no-op', async () => {
    await fresh();
    const engine = createEngine();

    const [first, second] = await Promise.all([
      engine.syncOnce('app-start'),
      engine.syncOnce('watchlist-change'),
    ]);

    // Exactly one sync round happened for two concurrent triggers.
    expect(server.pullCalls).toBe(1);
    expect(second).toBe(first); // the repeat returns the in-flight result

    // After completion a new trigger runs a fresh sync (not blocked).
    await engine.syncOnce('manual');
    expect(server.pullCalls).toBe(2);
  });

  it('start() syncs periodically; stop() stops the timer', async () => {
    await fresh();
    // Real timers: fake-indexeddb request dispatch needs a running clock,
    // so fake timers would deadlock the IDB-backed sync rounds.
    const engine = createEngine(undefined, { intervalMs: 20 });
    engine.start();

    await vi.waitFor(() => {
      expect(server.pullCalls).toBeGreaterThanOrEqual(3);
    });

    engine.stop();
    const at = server.pullCalls;
    await new Promise((resolve) => setTimeout(resolve, 100));
    // stop() stops the TIMER but leaves an in-flight round to finish (the
    // engine's documented contract), so at most ONE more pull can land after
    // the snapshot; a still-running timer would add ~5 rounds per 100 ms at
    // intervalMs=20 and blow past the bound.
    expect(server.pullCalls).toBeLessThanOrEqual(at + 1);
  });

  it('the online event triggers a sync while started', async () => {
    await fresh();
    const target = new EventTarget();
    const engine = createEngine(undefined, { eventTarget: target, intervalMs: 1_000_000 });
    engine.start();

    target.dispatchEvent(new Event('online'));
    await vi.waitFor(() => {
      expect(server.pullCalls).toBe(1);
    });

    engine.stop();
  });

  it('start() tolerates a window global without EventTarget methods (React Native)', async () => {
    await fresh();
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
    (globalThis as { window?: unknown }).window = {};
    try {
      const engine = createEngine(undefined, { intervalMs: 1_000_000 });
      expect(() => engine.start()).not.toThrow();
      engine.stop();
    } finally {
      if (descriptor !== undefined) {
        Object.defineProperty(globalThis, 'window', descriptor);
      } else {
        delete (globalThis as { window?: unknown }).window;
      }
    }
  });

  it('a failed pull is recorded in the result, never thrown; ops stay; the next sync recovers', async () => {
    await fresh();
    await store.enqueue({
      entity: 'watchlist',
      entityKey: watchlistKey('p1', 1),
      fields: watchlistRow('p1', 1, 10),
    });
    let transportDown = true;
    const flakyApi: SyncApi = {
      async push(req) {
        if (transportDown) {
          throw new Error('network down');
        }
        return server.push(req);
      },
      async pull(cursor, limit, generation) {
        if (transportDown) {
          throw new Error('network down');
        }
        return server.pull(cursor, limit, generation);
      },
      bootstrap: () => server.bootstrap(),
    };
    const engine = createEngine(flakyApi);

    const failed = await engine.syncOnce('manual');

    expect(failed.ok).toBe(false);
    expect(failed.error).toBe('network down');
    expect(failed.pull).toBeNull();
    expect(failed.push?.networkError).toBe(true);
    // The op stays in the outbox for a retry (no silent data loss).
    const ops = await readAll<OutboxOp>(store, 'outbox');
    expect(ops).toHaveLength(1);
    expect(ops[0]!.entity).toBe('watchlist');

    // Recovery: the transport comes back; the next trigger completes.
    // (now advances past the push backoff window opened by the failed round.)
    transportDown = false;
    now += 1_000;
    const recovered = await engine.syncOnce('online');
    expect(recovered.ok).toBe(true);
    expect(recovered.push?.applied).toEqual(['op-1']);
    expect(await store.getCursor()).toBe(1);
  });

  // Wipe generation (ADR-029): a push 409 is a resync signal, not a network
  // failure - the round is marked NOT ok, but the pull phase still runs (that
  // is where the bootstrap recovery happens in the same round).
  it('a push 409 resync signal fails the round but the pull phase still runs', async () => {
    await fresh();
    await store.enqueue({
      entity: 'watchlist',
      entityKey: watchlistKey('p1', 1),
      fields: watchlistRow('p1', 1, 10),
    });
    let pushFailed = true;
    const resyncApi: SyncApi = {
      async push(req) {
        if (pushFailed) {
          pushFailed = false;
          throw new UserDataError('FULL_RESYNC_REQUIRED', 'generation mismatch');
        }
        return server.push(req);
      },
      pull: (cursor, limit, generation) => server.pull(cursor, limit, generation),
      bootstrap: () => server.bootstrap(),
    };
    const engine = createEngine(resyncApi);

    const result = await engine.syncOnce('manual');

    expect(result.ok).toBe(false);
    expect(result.push?.resyncRequired).toBe(true);
    expect(result.push?.networkError).toBe(false);
    // The pull phase RAN after the push 409: the bootstrap recovery happens
    // there (the same round's pull gates with 409 too and bootstraps).
    expect(result.pull).not.toBeNull();
    // The op stays pending for the next round (with the refreshed generation).
    expect(await readAll<OutboxOp>(store, 'outbox')).toHaveLength(1);
  });

  it('while started, a failed sync is retried after backoffMs', async () => {
    await fresh();
    let pullAttempts = 0;
    const flakyApi: SyncApi = {
      push: (req) => server.push(req),
      async pull(cursor, limit, generation) {
        pullAttempts += 1;
        if (pullAttempts === 1) {
          throw new Error('transient');
        }
        return server.pull(cursor, limit, generation);
      },
      bootstrap: () => server.bootstrap(),
    };
    const engine = createEngine(flakyApi, { backoffMs: 20, intervalMs: 1_000_000 });
    engine.start();

    const first = await engine.syncOnce('manual');
    expect(first.ok).toBe(false);
    expect(pullAttempts).toBe(1);

    // The engine schedules one retry after backoffMs.
    await vi.waitFor(() => {
      expect(pullAttempts).toBe(2);
    });
    engine.stop();
  });

  describe('SyncEngine clientVersion pass-through (ADR-030 phase 3)', () => {
    it('forwards the engine clientVersion to the push transport', async () => {
      await fresh();
      let seen: PushTransportOptions | undefined;
      const recordingApi: SyncApi = {
        push: (req, opts) => {
          seen = opts;
          return server.push(req);
        },
        pull: (cursor, limit, generation) => server.pull(cursor, limit, generation),
        bootstrap: () => server.bootstrap(),
      };
      await store.enqueue({
        entity: 'watchlist',
        entityKey: watchlistKey('p1', 1),
        fields: watchlistRow('p1', 1, 10),
      });
      const engine = createEngine(recordingApi, { clientVersion: '2.0.0' });

      await engine.syncOnce('manual');

      expect(seen).toEqual({ clientVersion: '2.0.0' });
    });

    it('legacy engine (no clientVersion): transport receives no options', async () => {
      await fresh();
      let seen: PushTransportOptions | undefined;
      const recordingApi: SyncApi = {
        push: (req, opts) => {
          seen = opts;
          return server.push(req);
        },
        pull: (cursor, limit, generation) => server.pull(cursor, limit, generation),
        bootstrap: () => server.bootstrap(),
      };
      await store.enqueue({
        entity: 'watchlist',
        entityKey: watchlistKey('p1', 1),
        fields: watchlistRow('p1', 1, 10),
      });
      const engine = createEngine(recordingApi);

      await engine.syncOnce('manual');

      expect(seen).toBeUndefined();
    });
  });

  // Task 6 (ADR-030 slice 2): the logout-drain primitive. Contract: resolves
  // when no sync round is in flight; call AFTER stop() (stop guarantees no
  // new round starts); never rejects (rounds never reject).
  describe('SyncEngine.awaitIdle (task 6: logout drain)', () => {
    it('resolves immediately when no round was ever started', async () => {
      await fresh();
      const engine = createEngine();

      await engine.awaitIdle(); // nothing in flight: immediate resolve

      expect(server.pullCalls).toBe(0);
    });

    it('waits for an in-flight round; resolves once it settles', async () => {
      await fresh();
      await store.enqueue({
        entity: 'watchlist',
        entityKey: watchlistKey('p1', 1),
        fields: watchlistRow('p1', 1, 10),
      });
      // Manual deferred gate parks the round inside the push transport, so
      // the non-resolution check is deterministic (no real sleeps).
      let releasePush: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        releasePush = resolve;
      });
      let pushCalls = 0;
      const gatingApi: SyncApi = {
        async push(req) {
          pushCalls += 1;
          await gate; // parked until the test releases it
          return server.push(req);
        },
        pull: (cursor, limit, generation) => server.pull(cursor, limit, generation),
        bootstrap: () => server.bootstrap(),
      };
      const engine = createEngine(gatingApi);

      const round = engine.syncOnce('manual');
      const idle = engine.awaitIdle();
      let idleResolved = false;
      void idle.then(() => {
        idleResolved = true;
      });

      // The round is parked at the gated push: awaitIdle must NOT resolve yet.
      await vi.waitFor(() => {
        expect(pushCalls).toBe(1);
      });
      expect(idleResolved).toBe(false);

      releasePush();
      const result = await round;
      expect(result.ok).toBe(true);
      await idle; // resolves once the in-flight round settles
      expect(idleResolved).toBe(true);
    });

    it('after stop(): waits for the in-flight round, then resolves; no new rounds start', async () => {
      await fresh();
      const engine = createEngine(undefined, { intervalMs: 1_000_000 });
      engine.start();

      const round = engine.syncOnce('manual');
      engine.stop(); // logout flow: stop first, then drain
      const idle = engine.awaitIdle(); // in flight: must wait for the round

      await round;
      await idle; // resolves once the in-flight round settles

      // stop() guarantees no new round starts: the counter stays put.
      expect(server.pullCalls).toBe(1);
    });
  });
});
