/**
 * Task 3.2: pull application and full resync.
 *
 * Spec authority: docs/knowledge/06-Backend/User Data and Sync.md
 * («Контракт /v1/sync/*», правила 4, 6, 8, 12, 16; «Дубликаты торрентов»:
 * metadataConflict - локальный маркер подтверждения, pull/bootstrap его
 * не сбрасывают).
 */

import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it } from 'vitest';
import { UserDataError } from '../errors.js';
import { UserDataStore } from '../store.js';
import type {
  BootstrapResponse,
  OutboxOp,
  PullChange,
  PullResponse,
  PushResponse,
  SyncApi,
  Torrent,
  WatchlistItem,
} from '../types.js';
import { pullPending } from './pull.js';

interface FakeSyncApi extends SyncApi {
  pullCalls: Array<{ cursor: number; limit: number; generation: number }>;
  pullResponses: PullResponse[];
  pullError: Error | null;
  bootstrapCalls: number;
  bootstrapResponse: BootstrapResponse;
  /** Queue taking precedence over `bootstrapResponse`, one entry per call. */
  bootstrapResponses: BootstrapResponse[];
  /** Runs INSIDE the pull request, before the response is returned. */
  onPullCall: ((callIndex: number) => Promise<void>) | null;
  /** Runs INSIDE the bootstrap request, before the response is returned. */
  onBootstrapCall: ((callIndex: number) => Promise<void>) | null;
}

function createFakeApi(): FakeSyncApi {
  const api: FakeSyncApi = {
    pullCalls: [],
    pullResponses: [],
    pullError: null,
    bootstrapCalls: 0,
    bootstrapResponse: { snapshot: {}, cursor: 0 },
    bootstrapResponses: [],
    onPullCall: null,
    onBootstrapCall: null,
    async push(): Promise<PushResponse> {
      throw new Error('push is not used by task 3.2');
    },
    async pull(cursor: number, limit: number, generation: number): Promise<PullResponse> {
      api.pullCalls.push({ cursor, limit, generation });
      if (api.pullError !== null) {
        throw api.pullError;
      }
      // Concurrent-commit simulation: the hook runs while the request is in
      // flight, before the (possibly stale) response is delivered.
      await api.onPullCall?.(api.pullCalls.length - 1);
      const next = api.pullResponses.shift();
      if (next === undefined) {
        // The server AT the current cursor answers with an empty terminal
        // page - this is where the rule-16 confirming pull lands.
        return { changes: [], nextCursor: cursor, hasMore: false };
      }
      return next;
    },
    async bootstrap(): Promise<BootstrapResponse> {
      const callIndex = api.bootstrapCalls;
      api.bootstrapCalls += 1;
      await api.onBootstrapCall?.(callIndex);
      return api.bootstrapResponses.shift() ?? api.bootstrapResponse;
    },
  };
  return api;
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

function watchlistRow(tmdbId: number, addedAt: number): WatchlistItem {
  return {
    profileId: 'p1',
    mediaType: 'movie',
    tmdbId,
    addedAt,
    status: 'added',
    updatedAt: addedAt,
    deleted: false,
  };
}

function watchlistChange(tmdbId: number, addedAt: number, seq: number): PullChange {
  return {
    entity: 'watchlist',
    entityKey: JSON.stringify(['p1', 'movie', tmdbId]),
    fields: watchlistRow(tmdbId, addedAt),
    deleted: false,
    seq,
  };
}

const HEX_A = 'ab'.repeat(20);
const HEX_B = 'cd'.repeat(20);

/** Server-style torrent revision: the flag defaults to false; the flag is a
 * SERVER column now (ADR-019 amendment - a mismatch raises it at a fresh
 * seq), so revisions carrying it arrive as-is. */
function torrentRow(infohash: string, title: string, sizeBytes: number): Torrent {
  return { infohash, title, sizeBytes, addedAt: 1, lastUsedAt: 1, metadataConflict: false };
}

function torrentChange(
  infohash: string,
  title: string,
  sizeBytes: number,
  seq: number,
): PullChange {
  return {
    entity: 'torrent',
    entityKey: infohash,
    fields: torrentRow(infohash, title, sizeBytes),
    deleted: false,
    seq,
  };
}

describe('pull application (task 3.2: pull + apply + bootstrap)', () => {
  let factory: IDBFactory;
  let store: UserDataStore;
  let api: FakeSyncApi;
  let now: number;
  let idCounter: number;
  const nowFn = (): number => now;
  const randomId = (): string => `op-${(idCounter += 1)}`;

  beforeEach(async () => {
    factory = new IDBFactory();
    now = 1000;
    idCounter = 0;
    store = new UserDataStore({ factory, now: nowFn, randomId });
    await store.init('acc1');
    api = createFakeApi();
  });

  it('applies changes and advances the cursor; empty pull still advances to nextCursor', async () => {
    api.pullResponses = [
      {
        changes: [watchlistChange(1, 10, 1), watchlistChange(2, 11, 2)],
        nextCursor: 2,
        hasMore: false,
      },
    ];

    const outcome = await pullPending(api, store);

    expect(outcome.applied).toBe(2);
    expect(outcome.skipped).toBe(0);
    expect(outcome.cursor).toBe(2);
    expect(outcome.resynced).toBe(false);
    const rows = await readAll<WatchlistItem>(store, 'watchlist');
    expect(rows.map((r) => r.tmdbId)).toEqual([1, 2]);
    expect(await store.getCursor()).toBe(2);
    expect(api.pullCalls).toEqual([{ cursor: 0, limit: 200, generation: 0 }]);
  });

  it('ADR-039: pull stores watchlist seq and revive binds it as baseSeq', async () => {
    api.pullResponses = [
      {
        changes: [
          {
            ...watchlistChange(9, 10, 5),
            deleted: true,
            fields: { ...watchlistRow(9, 10), deleted: true },
          },
        ],
        nextCursor: 5,
        hasMore: false,
      },
    ];
    await pullPending(api, store);
    const raw = await readAll<WatchlistItem & { seq?: number }>(store, 'watchlist');
    expect(raw[0]?.seq).toBe(5);

    await store.putWatchlist(
      { profileId: 'p1', mediaType: 'movie', tmdbId: 9, addedAt: 20 },
      { revive: true, opId: 'wl-revive' },
    );
    const reviveOp = (await readAll<OutboxOp>(store, 'outbox')).find(
      (op) => op.opId === 'wl-revive',
    );
    expect(reviveOp?.baseSeq).toBe(5);
    expect(reviveOp?.intent).toBe('add');
    expect(reviveOp?.fields).toEqual({
      profileId: 'p1', mediaType: 'movie', tmdbId: 9,
      addedAt: 20, status: 'added', updatedAt: 20,
    });
    const listed = await store.listWatchlist('p1');
    expect(listed).toEqual([
      {
        profileId: 'p1', mediaType: 'movie', tmdbId: 9,
        addedAt: 20, status: 'added', updatedAt: 20,
      },
    ]);
    expect('seq' in listed[0]!).toBe(false);
  });

  it('ADR-039: bootstrap keeps watchlist seq and a live update preserves it locally', async () => {
    api.pullError = new UserDataError('FULL_RESYNC_REQUIRED', 'cursor below retained_seq');
    api.bootstrapResponse = {
      snapshot: { watchlist: [{ ...watchlistRow(42, 5), seq: 9 }] },
      cursor: 9,
    };
    await pullPending(api, store);
    const before = await readAll<WatchlistItem & { seq?: number }>(store, 'watchlist');
    expect(before[0]?.seq).toBe(9);

    await store.putWatchlist(
      { profileId: 'p1', mediaType: 'movie', tmdbId: 42, status: 'watching' },
      { opId: 'wl-update' },
    );
    const after = await readAll<WatchlistItem & { seq?: number }>(store, 'watchlist');
    expect(after[0]?.seq).toBe(9);
    const op = (await readAll<OutboxOp>(store, 'outbox')).find(
      (o) => o.opId === 'wl-update',
    );
    expect('seq' in op!.fields).toBe(false);
    expect('seq' in (await store.listWatchlist('p1'))[0]!).toBe(false);
  });

  // Wipe generation (ADR-029): every pull carries the stored generation and
  // the applied page persists the response's generation (missing == 0, the
  // backward-compat convention).
  it('pullPending sends the stored generation with every pull', async () => {
    await store.setGeneration(3);
    api.pullResponses = [{ changes: [], nextCursor: 0, hasMore: false }];

    await pullPending(api, store);

    expect(api.pullCalls).toEqual([{ cursor: 0, limit: 200, generation: 3 }]);
  });

  it('applied page persists the response generation', async () => {
    api.pullResponses = [
      { changes: [watchlistChange(1, 10, 1)], nextCursor: 1, hasMore: false, generation: 7 },
    ];

    const outcome = await pullPending(api, store);

    expect(outcome.cursor).toBe(1);
    expect(await store.getGeneration()).toBe(7);
  });

  it('response without generation is tolerated: stored generation stays 0', async () => {
    api.pullResponses = [{ changes: [], nextCursor: 0, hasMore: false }];

    await pullPending(api, store);

    expect(await store.getGeneration()).toBe(0);
  });

  it('duplicate seq is idempotent: re-applying the same page changes nothing', async () => {
    const page: PullResponse = {
      changes: [watchlistChange(1, 10, 1), watchlistChange(2, 11, 2)],
      nextCursor: 2,
      hasMore: false,
    };
    api.pullResponses = [page, { ...page }];

    const first = await pullPending(api, store);
    const second = await pullPending(api, store);

    expect(first.applied).toBe(2);
    expect(second.applied).toBe(0);
    expect(second.skipped).toBe(2);
    expect(second.cursor).toBe(2); // never regresses, never double-applies
    const rows = await readAll<WatchlistItem>(store, 'watchlist');
    expect(rows).toHaveLength(2);
  });

  it('mixed page: changes at/below the cursor are skipped, newer ones applied', async () => {
    await putRow(store, 'watchlist', watchlistRow(1, 10));
    api.pullResponses = [
      {
        changes: [
          watchlistChange(1, 99, 1), // seq <= cursor: already applied
          watchlistChange(3, 12, 5), // newer: applied
        ],
        nextCursor: 5,
        hasMore: false,
      },
    ];
    await store.setCursor(2); // cursor already past seq 1-2

    const outcome = await pullPending(api, store);

    expect(outcome.applied).toBe(1);
    expect(outcome.skipped).toBe(1);
    expect(outcome.cursor).toBe(5);
    const rows = await readAll<WatchlistItem>(store, 'watchlist');
    expect(rows.map((r) => r.tmdbId)).toEqual([1, 3]);
    // The stale duplicate did NOT overwrite the applied row.
    expect(rows.find((r) => r.tmdbId === 1)!.addedAt).toBe(10);
  });

  it('hasMore -> next pull continues from nextCursor until hasMore=false', async () => {
    api.pullResponses = [
      { changes: [watchlistChange(1, 10, 1)], nextCursor: 1, hasMore: true },
      { changes: [watchlistChange(2, 11, 2)], nextCursor: 2, hasMore: true },
      { changes: [watchlistChange(3, 12, 3)], nextCursor: 3, hasMore: false },
    ];

    const outcome = await pullPending(api, store, { limit: 50 });

    expect(outcome.rounds).toBe(3);
    expect(outcome.applied).toBe(3);
    expect(outcome.cursor).toBe(3);
    expect(api.pullCalls).toEqual([
      { cursor: 0, limit: 50, generation: 0 },
      { cursor: 1, limit: 50, generation: 0 },
      { cursor: 2, limit: 50, generation: 0 },
    ]);
    expect(await readAll(store, 'watchlist')).toHaveLength(3);
  });

  it('rule 8: changes with invalid infohash/profileId are dropped, cursor still advances', async () => {
    api.pullResponses = [
      {
        changes: [
          {
            entity: 'watchlist',
            entityKey: JSON.stringify(['', 'movie', 9]),
            fields: { profileId: '', mediaType: 'movie', tmdbId: 9, addedAt: 1 },
            deleted: false,
            seq: 1,
          },
          {
            entity: 'torrent',
            entityKey: '',
            fields: { infohash: '', name: 'x' },
            deleted: false,
            seq: 2,
          },
          watchlistChange(4, 13, 3),
        ],
        nextCursor: 3,
        hasMore: false,
      },
    ];

    const outcome = await pullPending(api, store);

    expect(outcome.invalidDropped).toBe(2);
    expect(outcome.applied).toBe(1);
    expect(outcome.cursor).toBe(3); // an invalid row never blocks the cursor
    expect(await readAll(store, 'watchlist')).toHaveLength(1);
    expect(await readAll(store, 'torrents')).toHaveLength(0);
  });

  it('full_resync_required -> bootstrap replaces syncable data, keeps outbox/device-local state', async () => {
    // Local state: a watchlist row, a progress row, a pending outbox op,
    // a device-local torrentSources row and the active profile pointer.
    await putRow(store, 'watchlist', watchlistRow(7, 10));
    await putRow(store, 'progress', {
      profileId: 'p1',
      mediaType: 'movie',
      tmdbId: 550,
      season: 0,
      episode: 0,
      positionMs: 100,
      durationMs: 1000,
      completed: false,
      updatedAt: 1,
    });
    await store.enqueue({
      entity: 'watchlist',
      entityKey: '["p1","movie",8]',
      fields: watchlistRow(8, 11),
    });
    await putRow(store, 'torrentSources', {
      sourceId: 'src1',
      infohash: 'abc',
      fileIndex: 0,
    });
    const metaTx = store.database.db.transaction('meta', 'readwrite');
    metaTx.objectStore('meta').put({ key: 'activeProfileId', value: 'p1' });
    await new Promise<void>((resolve, reject) => {
      metaTx.oncomplete = () => resolve();
      metaTx.onerror = () => reject(metaTx.error);
    });

    api.pullError = new UserDataError('FULL_RESYNC_REQUIRED', 'cursor below retained_seq');
    api.bootstrapResponse = {
      snapshot: {
        watchlist: [watchlistRow(42, 5)],
        profiles: [
          {
            profileId: 'p1',
            kind: 'adult',
            name: 'Мой профиль',
            familyVisible: true,
            deleted: false,
            createdAt: 1,
          },
        ],
      },
      cursor: 10,
    };

    const outcome = await pullPending(api, store);

    expect(outcome.resynced).toBe(true);
    expect(outcome.cursor).toBe(10);
    expect(api.bootstrapCalls).toBe(1);
    expect(api.pullCalls).toHaveLength(1); // pull failed once; no retry loop

    // Replaced: the snapshot is the full truth for syncable stores.
    const watchlist = await readAll<WatchlistItem>(store, 'watchlist');
    expect(watchlist.map((r) => r.tmdbId)).toEqual([42]); // old row 7 replaced
    // Stores absent from the snapshot were cleared (progress gone).
    expect(await readAll(store, 'progress')).toHaveLength(0);
    // Device-local state survives.
    expect(await readAll(store, 'torrentSources')).toHaveLength(1);
    const metaRows = await readAll<{ key: string; value: unknown }>(store, 'meta');
    expect(metaRows.find((r) => r.key === 'activeProfileId')?.value).toBe('p1');
    // Rule 12: bootstrap never acks pending ops.
    const ops = await readAll<OutboxOp>(store, 'outbox');
    expect(ops).toHaveLength(1);
    expect(ops[0]!.entity).toBe('watchlist');
    // Rule 16: bootstrap is a recovery point -> boundary recorded.
    const state = await store.getSyncState();
    expect(state.queueCounter).toBe(1);
    expect(state.recoveryBoundaries).toEqual([2]);
    expect(await store.getCursor()).toBe(10);
  });

  it('bootstrap is atomic: snapshot rows, cursor and recovery boundary commit together', async () => {
    api.pullError = new UserDataError('FULL_RESYNC_REQUIRED', 'stale cursor');
    api.bootstrapResponse = {
      snapshot: { watchlist: [watchlistRow(5, 1)] },
      cursor: 7,
    };

    const outcome = await pullPending(api, store);

    expect(outcome.resynced).toBe(true);
    expect(await store.getCursor()).toBe(7);
    expect(await readAll(store, 'watchlist')).toHaveLength(1);
    const state = await store.getSyncState();
    expect(state.recoveryBoundaries).toEqual([1]); // queueCounter 0 + 1
  });

  // ---- Wipe generation (ADR-029): a bootstrap whose generation DIFFERS
  // from the stored one is a WIPE: the snapshot is applied with a cursor
  // RESET (the stale-snapshot guard must not reject it - CodeRabbit Major,
  // PR #47) and the pending outbox is CLEARED (owner decision 2026-12-16:
  // stale offline edits must not resurrect data the user deleted; a rule-12
  // exception for the wipe branch only).

  it('wipe bootstrap (generation mismatch) applies with a cursor RESET and clears the outbox', async () => {
    // Local state: cursor 7, a syncable row and a pending op (offline edits
    // written before the wipe).
    await store.setCursor(7);
    await putRow(store, 'watchlist', watchlistRow(7, 10));
    await store.enqueue({
      entity: 'watchlist',
      entityKey: '["p1","movie",8]',
      fields: watchlistRow(8, 11),
    });

    // The server wiped: generation 0 -> 1, last_seq reset to 0. Pull gates
    // with 409; bootstrap carries the post-wipe snapshot.
    api.pullError = new UserDataError('FULL_RESYNC_REQUIRED', 'generation mismatch');
    api.bootstrapResponse = { snapshot: {}, cursor: 0, generation: 1 };

    const outcome = await pullPending(api, store);

    // KEY regression: the stale-snapshot guard must NOT reject the post-wipe
    // bootstrap (cursor 0 < local 7) - otherwise the 409 cycle never ends.
    expect(outcome.resynced).toBe(true);
    expect(outcome.cursor).toBe(0); // RESET to response.cursor, not max(7, 0)
    expect(await store.getCursor()).toBe(0);
    expect(await store.getGeneration()).toBe(1);
    // The snapshot replaces everything: the pre-wipe row is gone.
    expect(await readAll(store, 'watchlist')).toHaveLength(0);
    // Owner decision 2026-12-16: the wipe clears the pending outbox.
    expect(await readAll<OutboxOp>(store, 'outbox')).toHaveLength(0);
  });

  it('wipe bootstrap applies a snapshot from other devices with its own cursor', async () => {
    await store.setCursor(7);
    api.pullError = new UserDataError('FULL_RESYNC_REQUIRED', 'generation mismatch');
    api.bootstrapResponse = {
      snapshot: { watchlist: [watchlistRow(42, 5)] },
      cursor: 5,
      generation: 1,
    };

    const outcome = await pullPending(api, store);

    expect(outcome.resynced).toBe(true);
    expect(outcome.cursor).toBe(5); // response.cursor, not max(7, 5)
    expect(await store.getCursor()).toBe(5);
    expect(await store.getGeneration()).toBe(1);
    expect((await readAll<WatchlistItem>(store, 'watchlist')).map((r) => r.tmdbId)).toEqual([42]);
  });

  it('equal generation + stale cursor is still rejected (PR #41 regression)', async () => {
    // A bootstrap with the SAME generation never resets the cursor: the
    // stale-snapshot guard keeps rejecting it untouched.
    await store.setGeneration(2);
    await store.setCursor(9);
    api.pullError = new UserDataError('FULL_RESYNC_REQUIRED', 'cursor below retained_seq');
    api.bootstrapResponse = {
      snapshot: { watchlist: [watchlistRow(42, 5)] },
      cursor: 3,
      generation: 2, // equal -> NOT a wipe
    };

    const outcome = await pullPending(api, store);

    expect(outcome.resynced).toBe(false);
    expect(outcome.cursor).toBe(9); // the committed cursor is unchanged
    expect(await store.getCursor()).toBe(9);
    expect(await readAll(store, 'watchlist')).toHaveLength(0); // nothing replaced
    expect(await store.getGeneration()).toBe(2);
  });

  it('equal-generation bootstrap keeps the outbox (rule 12) and the max() cursor', async () => {
    await store.setGeneration(1);
    await store.setCursor(4);
    await store.enqueue({
      entity: 'watchlist',
      entityKey: '["p1","movie",8]',
      fields: watchlistRow(8, 11),
    });
    api.pullError = new UserDataError('FULL_RESYNC_REQUIRED', 'stale cursor');
    api.bootstrapResponse = {
      snapshot: { watchlist: [watchlistRow(42, 5)] },
      cursor: 6,
      generation: 1, // equal -> not a wipe
    };

    const outcome = await pullPending(api, store);

    expect(outcome.resynced).toBe(true);
    expect(outcome.cursor).toBe(6); // max(4, 6) - the equal branch keeps max()
    expect(await readAll<OutboxOp>(store, 'outbox')).toHaveLength(1); // rule 12
    expect(await store.getGeneration()).toBe(1);
  });

  // Generation binding (Greptile P1 + CodeRabbit Major, PR #48): a response is
  // valid only for the generation the run SENT. A generation change committed
  // by another sync consumer while the request was in flight SUPERSEDES the
  // response: it is rejected untouched - no rows, no cursor/generation
  // rollback, no outbox clear - and the run retries under the fresh
  // generation. Genuine changes within one uncontended run (wipe AND
  // server-backup restore) still apply.

  it('page superseded by a concurrent wipe: rejected untouched, pull restarts under the fresh generation', async () => {
    await store.setCursor(4);
    // Another sync consumer commits the wipe while our pull is in flight.
    api.onPullCall = async () => {
      await store.setGeneration(1);
      await store.setCursor(0);
    };
    api.pullResponses = [
      // Stale PRE-wipe page: built before the wipe, delivered after it.
      { changes: [watchlistChange(1, 10, 5)], nextCursor: 5, hasMore: false, generation: 0 },
      // The restart under the fresh generation lands on the terminal page.
      { changes: [], nextCursor: 0, hasMore: false, generation: 1 },
    ];

    const outcome = await pullPending(api, store);

    // The stale page left NO trace: no resurrected row, no rolled-back
    // generation, no cursor regression.
    expect(await readAll<WatchlistItem>(store, 'watchlist')).toHaveLength(0);
    expect(await store.getGeneration()).toBe(1);
    expect(await store.getCursor()).toBe(0);
    expect(api.pullCalls).toEqual([
      { cursor: 4, limit: 200, generation: 0 },
      { cursor: 0, limit: 200, generation: 1 },
    ]);
    expect(outcome.applied).toBe(0);
  });

  it('superseded restart pulls under the transaction pair, not a later generation re-read', async () => {
    await store.setCursor(4);
    let firstCall = true;
    api.onPullCall = async () => {
      if (!firstCall) {
        return;
      }
      firstCall = false;
      // Another consumer commits the wipe while the first pull is in flight.
      await store.setGeneration(1);
      await store.setCursor(0);
    };
    api.pullResponses = [
      // Stale PRE-wipe page: built before the wipe, delivered after it.
      { changes: [watchlistChange(1, 10, 5)], nextCursor: 5, hasMore: false, generation: 0 },
      // Terminal page under generation 2 (server contract: a response carries
      // the generation of the request it answers).
      { changes: [], nextCursor: 0, hasMore: false, generation: 2 },
    ];
    // Greptile P1 (PR #48 round 2): a SECOND generation change lands exactly
    // when the restart re-reads the generation. The restart must reuse the
    // (cursor, generation) pair read by the SAME transaction that rejected the
    // page - re-reading the generation separately pairs the transaction's
    // stale cursor with the newer generation, and once other devices raise the
    // server cursor past it, both server gates pass and the changes in between
    // are skipped permanently.
    const originalGetGeneration = store.getGeneration.bind(store);
    let generationReads = 0;
    store.getGeneration = async (): Promise<number> => {
      generationReads += 1;
      if (generationReads === 2) {
        await store.setGeneration(2); // the second change commits HERE
        return 2;
      }
      return originalGetGeneration();
    };

    const outcome = await pullPending(api, store);

    // Round 2 pulls under the transaction pair (cursor 0, generation 1) - NOT
    // the separately re-read generation 2; the terminal response persists
    // generation 2 atomically with the cursor.
    expect(api.pullCalls).toEqual([
      { cursor: 4, limit: 200, generation: 0 },
      { cursor: 0, limit: 200, generation: 1 },
    ]);
    expect(await readAll<WatchlistItem>(store, 'watchlist')).toHaveLength(0);
    expect(await store.getGeneration()).toBe(2);
    expect(await store.getCursor()).toBe(0);
    expect(outcome.applied).toBe(0);
  });

  it('bootstrap superseded by a concurrent wipe: rejected untouched, the retry applies the post-wipe state and keeps post-wipe ops', async () => {
    await store.setCursor(4);
    api.pullError = new UserDataError('FULL_RESYNC_REQUIRED', 'generation mismatch');
    // Another consumer commits the wipe, its recovery (cursor 10) and a fresh
    // offline edit while THIS run's bootstrap request is in flight.
    api.onBootstrapCall = async (callIndex) => {
      if (callIndex === 0) {
        await store.setGeneration(1);
        await store.setCursor(10);
        await store.enqueue({
          entity: 'watchlist',
          entityKey: '["p1","movie",9]',
          fields: watchlistRow(9, 12),
        });
      }
    };
    api.bootstrapResponses = [
      // In-flight response: PRE-wipe snapshot, built before the wipe.
      { snapshot: { watchlist: [watchlistRow(42, 5)] }, cursor: 4, generation: 0 },
      // Retry under the fresh generation: the server's current state.
      { snapshot: { watchlist: [watchlistRow(99, 1)] }, cursor: 10, generation: 1 },
    ];

    const outcome = await pullPending(api, store);

    expect(outcome.resynced).toBe(true);
    expect(api.bootstrapCalls).toBe(2); // the superseded response was retried
    // The superseded response left no trace: the pre-wipe row is absent and
    // the post-wipe snapshot was applied instead.
    const rows = await readAll<WatchlistItem>(store, 'watchlist');
    expect(rows.map((r) => r.tmdbId)).toEqual([99]);
    expect(await store.getGeneration()).toBe(1);
    expect(await store.getCursor()).toBe(10);
    // The post-wipe offline edit survived: a superseded response must NOT
    // clear the outbox - the wipe branch's clear belongs to the run that
    // actually applied the wipe.
    expect(await readAll<OutboxOp>(store, 'outbox')).toHaveLength(1);
  });

  it('server-backup restore (generation LOWER than stored) still applies within one uncontended run', async () => {
    // CodeRabbit Major, PR #48: the generation binding must not break a
    // genuine recovery where the server's generation moved BACKWARDS (backup
    // restore): stored === request generation, so the response is NOT
    // superseded and the wipe branch accepts the older snapshot.
    await store.setGeneration(1);
    await store.setCursor(10);
    api.pullError = new UserDataError('FULL_RESYNC_REQUIRED', 'generation mismatch');
    api.bootstrapResponse = {
      snapshot: { watchlist: [watchlistRow(7, 3)] },
      cursor: 3,
      generation: 0, // restored PRE-wipe state
    };

    const outcome = await pullPending(api, store);

    expect(outcome.resynced).toBe(true);
    expect(api.bootstrapCalls).toBe(1); // no retry: the response was valid
    expect(await store.getGeneration()).toBe(0);
    expect(await store.getCursor()).toBe(3); // RESET to response.cursor
    expect((await readAll<WatchlistItem>(store, 'watchlist')).map((r) => r.tmdbId)).toEqual([7]);
  });

  it('pull error without resync code propagates (no silent data loss)', async () => {
    api.pullError = new Error('network down');

    await expect(pullPending(api, store)).rejects.toThrow('network down');
    expect(api.bootstrapCalls).toBe(0);
  });

  // ---- metadataConflict marker preservation (CodeRabbit Minor, PR #41;
  // ADR-019 amendment) ----
  //
  // A locally pending confirmation (marker + the client-only
  // conflictingMetadata snapshot) survives delivered revisions: the
  // snapshot is what proves the confirmation is still pending. A marker
  // WITHOUT a snapshot is stale (the ack was already resolved - the server
  // now STORES the flag, so a delivered flag=false must clear it).

  it('a server torrent revision does not clear a locally pending conflict state', async () => {
    await putRow(store, 'torrents', {
      ...torrentRow(HEX_A, 'Local title', 100),
      metadataConflict: true,
      conflictOrigin: 'local',
      conflictingMetadata: { title: 'Local title', sizeBytes: 100 },
    });
    api.pullResponses = [
      {
        changes: [torrentChange(HEX_A, 'Server title', 200, 1)],
        nextCursor: 1,
        hasMore: false,
      },
    ];

    await pullPending(api, store);

    const row = (await readAll<Torrent>(store, 'torrents'))[0]!;
    expect(row.title).toBe('Server title'); // the server revision is applied
    expect(row.sizeBytes).toBe(200);
    expect(row.metadataConflict).toBe(true); // marker preserved for the UI
    expect(row.conflictingMetadata).toEqual({ title: 'Local title', sizeBytes: 100 });
    // The marker survived via the local-pending rule: it keeps its origin
    // ('local' - the server never saw this divergence; PR #52).
    expect(row.conflictOrigin).toBe('local');
    expect(row.seq).toBe(1); // revival binding (rule 11) intact
  });

  it('a marker WITHOUT a conflictingMetadata snapshot is cleared by a delivered flag=false', async () => {
    // The stale-marker case (ADR-019 amendment): the confirmation was
    // resolved (ack applied server-side), the local marker is leftover and
    // the delivered flag=false must clear it - otherwise the UI would
    // re-prompt for an already-resolved conflict.
    await putRow(store, 'torrents', { ...torrentRow(HEX_A, 'Local title', 100), metadataConflict: true });
    api.pullResponses = [
      {
        changes: [torrentChange(HEX_A, 'Server title', 200, 1)],
        nextCursor: 1,
        hasMore: false,
      },
    ];

    await pullPending(api, store);

    const row = (await readAll<Torrent>(store, 'torrents'))[0]!;
    expect(row.metadataConflict).toBe(false);
    expect(row.conflictingMetadata).toBeUndefined();
  });

  it('a delivered flag=true sets the marker even without a local pending state', async () => {
    // The server column propagates to every device carrying the row
    // (account-level pending-conflict state).
    await putRow(store, 'torrents', torrentRow(HEX_A, 'Local title', 100));
    api.pullResponses = [
      {
        changes: [
          {
            entity: 'torrent',
            entityKey: HEX_A,
            fields: { ...torrentRow(HEX_A, 'Server title', 200), metadataConflict: true },
            deleted: false,
            seq: 1,
          },
        ],
        nextCursor: 1,
        hasMore: false,
      },
    ];

    await pullPending(api, store);

    const row = (await readAll<Torrent>(store, 'torrents'))[0]!;
    expect(row.metadataConflict).toBe(true);
    expect(row.conflictingMetadata).toBeUndefined(); // no snapshot invented
    // A DELIVERED flag is server-raised (the server owns the column): the
    // discriminator says so (CodeRabbit Minor, PR #52).
    expect(row.conflictOrigin).toBe('server');
  });

  it('a delivered flag=true supersedes a locally pending origin (server raised it)', async () => {
    // The device had a local pending conflict ('local'); meanwhile another
    // device's write made the server raise the flag. The delivered flag=true
    // wins: the row's conflict is now server-raised, the local snapshot
    // survives alongside it.
    await putRow(store, 'torrents', {
      ...torrentRow(HEX_A, 'Local title', 100),
      metadataConflict: true,
      conflictOrigin: 'local',
      conflictingMetadata: { title: 'Local title', sizeBytes: 100 },
    });
    api.pullResponses = [
      {
        changes: [
          {
            entity: 'torrent',
            entityKey: HEX_A,
            fields: { ...torrentRow(HEX_A, 'Server title', 200), metadataConflict: true },
            deleted: false,
            seq: 1,
          },
        ],
        nextCursor: 1,
        hasMore: false,
      },
    ];

    await pullPending(api, store);

    const row = (await readAll<Torrent>(store, 'torrents'))[0]!;
    expect(row.metadataConflict).toBe(true);
    expect(row.conflictOrigin).toBe('server'); // delivered flag wins
    expect(row.conflictingMetadata).toEqual({ title: 'Local title', sizeBytes: 100 });
  });

  it('a torrent without a local marker applies the server revision unchanged', async () => {
    await putRow(store, 'torrents', torrentRow(HEX_A, 'Local title', 100));
    api.pullResponses = [
      {
        changes: [torrentChange(HEX_A, 'Server title', 200, 1)],
        nextCursor: 1,
        hasMore: false,
      },
    ];

    await pullPending(api, store);

    const row = (await readAll<Torrent>(store, 'torrents'))[0]!;
    expect(row.title).toBe('Server title');
    expect(row.metadataConflict).toBe(false); // no marker invented
    expect(row.conflictOrigin).toBeUndefined(); // no provenance invented
  });

  it('bootstrap replacement keeps locally pending conflict state', async () => {
    await putRow(store, 'torrents', {
      ...torrentRow(HEX_A, 'Local title', 100),
      metadataConflict: true,
      conflictOrigin: 'local',
      conflictingMetadata: { title: 'Local title', sizeBytes: 100 },
    });
    await putRow(store, 'torrents', torrentRow(HEX_B, 'Clean title', 50));
    api.pullError = new UserDataError('FULL_RESYNC_REQUIRED', 'stale cursor');
    api.bootstrapResponse = {
      snapshot: {
        torrents: [
          torrentRow(HEX_A, 'Server title', 200),
          torrentRow(HEX_B, 'Clean title', 50),
        ],
      },
      cursor: 3,
    };

    const outcome = await pullPending(api, store);

    expect(outcome.resynced).toBe(true);
    const rows = await readAll<Torrent>(store, 'torrents');
    expect(rows).toHaveLength(2);
    const conflicted = rows.find((r) => r.infohash === HEX_A)!;
    expect(conflicted.title).toBe('Server title');
    expect(conflicted.metadataConflict).toBe(true); // marker survived the replacement
    expect(conflicted.conflictingMetadata).toEqual({ title: 'Local title', sizeBytes: 100 });
    expect(conflicted.conflictOrigin).toBe('local'); // provenance kept with it
    const clean = rows.find((r) => r.infohash === HEX_B)!;
    expect(clean.metadataConflict).toBe(false); // no marker invented
    expect(clean.conflictOrigin).toBeUndefined();
  });
});

// ---- rule-16 deletion observation (CodeRabbit Major, PR #41) ----
//
// A delivered profile tombstone or wipe marker (progressHistoryWiped) marks
// the profile recovery-observed: pre-deletion epoch-less ops must NOT be
// auto-stamped with a restored epoch (that would bypass the STALE_EPOCH
// protection and auto-revive purged data). They stay held for the explicit
// keep/discard choice (spec: «если удаление обнаружено ... op'и, созданные
// до удаления, автоматически не штампуются»).

function profileChange(
  profileId: string,
  seq: number,
  over: Record<string, unknown> = {},
): PullChange {
  return {
    entity: 'profile',
    entityKey: profileId,
    fields: {
      profileId,
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      createdAt: 1,
      ...over,
    },
    deleted: over['deleted'] === true,
    seq,
  };
}

describe('pull deletion observation (rule 16 stamp guard)', () => {
  let factory: IDBFactory;
  let store: UserDataStore;
  let api: FakeSyncApi;

  beforeEach(async () => {
    factory = new IDBFactory();
    store = new UserDataStore({ factory });
    await store.init('acc1');
    api = createFakeApi();
  });

  it('profile tombstone marks the profile recovery-observed', async () => {
    api.pullResponses.push({
      changes: [profileChange('p1', 1, { deleted: true })],
      nextCursor: 1,
      hasMore: false,
    });

    await pullPending(api, store);

    expect(await store.listRecoveryObservedProfiles()).toEqual(new Set(['p1']));
  });

  it('a tombstone revived later on the same page cancels the row cascade but still records the observation', async () => {
    await putRow(store, 'progress', {
      profileId: 'p1',
      mediaType: 'movie',
      tmdbId: 550,
      season: 0,
      episode: 0,
      positionMs: 100,
      durationMs: 1000,
      completed: false,
      updatedAt: 1,
    });
    api.pullResponses.push({
      changes: [
        profileChange('p1', 1, { deleted: true }),
        profileChange('p1', 2, { deleted: false, dataEpoch: 'epoch-2', progressHistoryWiped: true }),
      ],
      nextCursor: 2,
      hasMore: false,
    });

    await pullPending(api, store);

    // The revival on the same page cancels the rule-16 row cascade...
    expect(await readAll(store, 'progress')).toHaveLength(1);
    // ...but the device still observed the deletion: the profile stays
    // recovery-observed for the stamp guard.
    expect(await store.listRecoveryObservedProfiles()).toEqual(new Set(['p1']));
  });

  it('a wipe-marker profile row (progressHistoryWiped) marks the profile recovery-observed', async () => {
    api.pullResponses.push({
      changes: [profileChange('p1', 1, { dataEpoch: 'epoch-2', progressHistoryWiped: true })],
      nextCursor: 1,
      hasMore: false,
    });

    await pullPending(api, store);

    expect(await store.listRecoveryObservedProfiles()).toEqual(new Set(['p1']));
  });

  it('bootstrap snapshot tombstones and wipe markers are recorded as recovery-observed', async () => {
    api.pullError = new UserDataError('FULL_RESYNC_REQUIRED', 'cursor below retained_seq');
    api.bootstrapResponse = {
      snapshot: {
        profiles: [
          {
            profileId: 'p1',
            kind: 'adult',
            name: 'P1',
            familyVisible: true,
            createdAt: 1,
            deleted: true,
          },
          {
            profileId: 'p2',
            kind: 'adult',
            name: 'P2',
            familyVisible: true,
            createdAt: 1,
            dataEpoch: 'epoch-2',
            progressHistoryWiped: true,
          },
        ],
      },
      cursor: 5,
    };

    const outcome = await pullPending(api, store);

    expect(outcome.resynced).toBe(true);
    expect(await store.listRecoveryObservedProfiles()).toEqual(new Set(['p1', 'p2']));
  });
});

// ---- stale bootstrap rejection + rule-16 tombstone cleanup (CodeRabbit PR #41) ----
//
// Major: a bootstrap snapshot whose cursor is behind the committed cursor is
// stale (another sync consumer already committed newer pages); applying it
// would pair old rows with the newer cursor and the next pull would skip the
// newer revisions (including deletions). It is rejected untouched.
// Minor: after full pagination, a profile that STILL reads as deleted gets its
// pre-pull progress/history ops removed from the outbox (the profile is gone;
// its unsynced data is never revived); ops written during/after the pull and
// revived/wipe-marker profiles keep theirs for the explicit keep/discard choice.

function activityOp(profileId: string): Record<string, unknown> {
  return {
    profileId,
    mediaType: 'movie',
    tmdbId: 550,
    season: 0,
    episode: 0,
    positionMs: 1,
    durationMs: 10,
    completed: false,
    updatedAt: 1,
  };
}

describe('pull stale-bootstrap rejection and tombstone cleanup', () => {
  let factory: IDBFactory;
  let store: UserDataStore;
  let api: FakeSyncApi;

  beforeEach(async () => {
    factory = new IDBFactory();
    store = new UserDataStore({ factory });
    await store.init('acc1');
    api = createFakeApi();
  });

  it('a stale bootstrap snapshot (cursor behind the committed one) is rejected untouched', async () => {
    api.pullResponses.push({
      changes: [watchlistChange(550, 10, 7)],
      nextCursor: 10,
      hasMore: false,
    });
    await pullPending(api, store);
    expect(await store.getCursor()).toBe(10);

    // Server demands resync but delivers an OLDER snapshot (delayed request).
    api.pullError = new UserDataError('FULL_RESYNC_REQUIRED', 'cursor below retained_seq');
    api.bootstrapResponse = {
      snapshot: { watchlist: [watchlistRow(999, 1)] }, // stale rows, older cursor
      cursor: 4,
    };

    const outcome = await pullPending(api, store);

    expect(outcome.resynced).toBe(false);
    expect(await store.getCursor()).toBe(10); // cursor untouched
    expect(await readAll<WatchlistItem>(store, 'watchlist')).toEqual([
      { ...watchlistRow(550, 10), seq: 7 },
    ]);
  });

  it('confirmed tombstone: pre-pull progress/history ops are removed from the outbox', async () => {
    await store.enqueue({ entity: 'progress', entityKey: 'k1', fields: activityOp('p1') });
    await store.enqueue({
      entity: 'history',
      entityKey: 'ev-1',
      fields: { eventId: 'ev-1', ...activityOp('p1'), startedAt: 1, deviceId: 'dev-1' },
    });

    api.pullResponses.push({
      changes: [profileChange('p1', 5, { deleted: true })],
      nextCursor: 5,
      hasMore: false,
    });

    await pullPending(api, store);

    expect(await readAll(store, 'outbox')).toHaveLength(0);
    // The terminal page did NOT authorize the deletion by itself: one extra
    // (confirming) pull ran from the terminal cursor first (rule 16).
    expect(api.pullCalls).toHaveLength(2);
  });

  it('cleanup is profile-scoped: another profile pending op survives', async () => {
    await store.enqueue({ entity: 'progress', entityKey: 'k2', fields: activityOp('p2') });

    api.pullResponses.push({
      changes: [profileChange('p1', 5, { deleted: true })],
      nextCursor: 5,
      hasMore: false,
    });

    await pullPending(api, store);

    const ops = await readAll<OutboxOp>(store, 'outbox');
    expect(ops).toHaveLength(1);
    expect(ops[0]?.fields['profileId']).toBe('p2');
  });

  it('ops written after the pull started survive the tombstone cleanup', async () => {
    await store.enqueue({ entity: 'progress', entityKey: 'k1', fields: activityOp('p1') });
    // The late op is enqueued DURING the in-flight pull request through the
    // real enqueue path (a real enqueue advances the queue counter, so a
    // cutoff captured only after the response would wrongly delete it -
    // CodeRabbit Minor, PR #41).
    const basePull = api.pull.bind(api);
    let enqueued = false;
    api.pull = async (cursor: number, limit: number): Promise<PullResponse> => {
      if (!enqueued) {
        enqueued = true;
        await store.enqueue({
          entity: 'progress',
          entityKey: 'k-late',
          fields: activityOp('p1'),
        });
      }
      return basePull(cursor, limit);
    };

    api.pullResponses.push({
      changes: [profileChange('p1', 5, { deleted: true })],
      nextCursor: 5,
      hasMore: false,
    });

    await pullPending(api, store);

    const ops = await readAll<OutboxOp>(store, 'outbox');
    expect(ops).toHaveLength(1);
    expect(ops[0]?.entityKey).toBe('k-late');
  });

  it('a revival delivered by the confirming pull cancels the cleanup (ops kept)', async () => {
    await store.enqueue({ entity: 'progress', entityKey: 'k1', fields: activityOp('p1') });

    // Terminal tombstone page ...
    api.pullResponses.push({
      changes: [profileChange('p1', 5, { deleted: true })],
      nextCursor: 5,
      hasMore: false,
    });
    // ... then the server commits the revival (higher seq). It is NOT in the
    // terminal response, so the confirming pull from cursor 5 delivers it and
    // the deletion is never confirmed (rule 16; CodeRabbit Major, PR #41).
    api.pullResponses.push({
      changes: [profileChange('p1', 6, { deleted: false, dataEpoch: 'epoch-2' })],
      nextCursor: 6,
      hasMore: false,
    });

    await pullPending(api, store);

    expect(await readAll(store, 'outbox')).toHaveLength(1); // kept for keep/discard
  });

  it('a transport failure between pages keeps the candidate; the retry reuses the stored per-profile boundary', async () => {
    await store.enqueue({ entity: 'progress', entityKey: 'k1', fields: activityOp('p1') }); // queueOrder 1

    const basePull = api.pull.bind(api);
    let calls = 0;
    api.pull = async (cursor: number, limit: number): Promise<PullResponse> => {
      calls += 1;
      if (calls === 2) {
        throw new Error('transient network failure');
      }
      return basePull(cursor, limit);
    };
    api.pullResponses.push({
      changes: [profileChange('p1', 5, { deleted: true })],
      nextCursor: 5,
      hasMore: true,
    });

    // Run 1: the tombstone page commits (cursor 5 + persisted candidate with
    // boundary 1), the next request fails -> the run rejects, the candidate SURVIVES.
    await expect(pullPending(api, store)).rejects.toThrow('transient network failure');

    // An op written between the runs (higher queueOrder) must survive.
    await store.enqueue({ entity: 'progress', entityKey: 'k2', fields: activityOp('p1') }); // queueOrder 2

    // Run 2: empty terminal pages (fake api default) -> confirm -> cleanup
    // with the STORED boundary (1), not run 2's later start counter: k1
    // removed, k2 kept.
    await pullPending(api, store);

    const ops = await readAll<OutboxOp>(store, 'outbox');
    expect(ops).toHaveLength(1);
    expect(ops[0]?.entityKey).toBe('k2');
  });

  it('a revived profile keeps its pending ops (restore flow, no deletion)', async () => {
    await store.enqueue({ entity: 'progress', entityKey: 'k1', fields: activityOp('p1') });

    api.pullResponses.push({
      changes: [
        profileChange('p1', 1, { deleted: true }),
        profileChange('p1', 2, { deleted: false, dataEpoch: 'epoch-2' }),
      ],
      nextCursor: 2,
      hasMore: false,
    });

    await pullPending(api, store);

    const ops = await readAll<OutboxOp>(store, 'outbox');
    expect(ops).toHaveLength(1); // kept for the explicit keep/discard choice
  });

  it('a wipe-marker (restored) profile keeps its pending ops', async () => {
    await store.enqueue({
      entity: 'history',
      entityKey: 'ev-1',
      fields: { eventId: 'ev-1', ...activityOp('p1'), startedAt: 1, deviceId: 'dev-1' },
    });

    api.pullResponses.push({
      changes: [profileChange('p1', 1, { dataEpoch: 'epoch-2', progressHistoryWiped: true })],
      nextCursor: 1,
      hasMore: false,
    });

    await pullPending(api, store);

    expect(await readAll(store, 'outbox')).toHaveLength(1);
  });
});

// ---- round-8 fixes (CodeRabbit PR #41): account binding, final revision,
// wipe-marker local wipe, per-profile recovery boundaries, targeted clear ----

describe('pull round-8 fixes', () => {
  let factory: IDBFactory;
  let store: UserDataStore;
  let api: FakeSyncApi;

  beforeEach(async () => {
    factory = new IDBFactory();
    store = new UserDataStore({ factory });
    await store.init('acc1');
    api = createFakeApi();
  });

  it('a mid-flight account re-init rejects the stale pull run before it writes (ACCOUNT_REBOUND)', async () => {
    // CodeRabbit Major security: api.pull for acc1 is pending when the store
    // re-binds to acc2; acc1's response must NOT land in acc2's database.
    const basePull = api.pull.bind(api);
    let rebound = false;
    api.pull = async (cursor: number, limit: number): Promise<PullResponse> => {
      if (!rebound) {
        rebound = true;
        await store.init('acc2');
      }
      return basePull(cursor, limit);
    };
    api.pullResponses.push({
      changes: [watchlistChange(550, 10, 7)],
      nextCursor: 10,
      hasMore: false,
    });

    await expect(pullPending(api, store)).rejects.toMatchObject({ code: 'ACCOUNT_REBOUND' });

    expect(await readAll<WatchlistItem>(store, 'watchlist')).toEqual([]); // acc2 untouched
  });

  it('a mid-flight account re-init rejects the bootstrap apply too (ACCOUNT_REBOUND)', async () => {
    api.pullError = new UserDataError('FULL_RESYNC_REQUIRED', 'cursor below retained_seq');
    const baseBootstrap = api.bootstrap.bind(api);
    api.bootstrap = async (): Promise<BootstrapResponse> => {
      const response = await baseBootstrap();
      await store.init('acc2'); // re-bind while the snapshot request is in flight
      return response;
    };
    api.bootstrapResponse = { snapshot: { watchlist: [watchlistRow(550, 1)] }, cursor: 3 };

    await expect(pullPending(api, store)).rejects.toMatchObject({ code: 'ACCOUNT_REBOUND' });

    expect(await readAll<WatchlistItem>(store, 'watchlist')).toEqual([]); // acc2 untouched
  });

  it('delete -> revive -> delete on one page: the FINAL tombstone decides candidacy', async () => {
    // CodeRabbit Minor: one page can carry delete -> revive -> delete for the
    // same profile; only the LAST revision decides cleanup candidacy, so the
    // candidate is not lost to the intermediate revival.
    await store.enqueue({ entity: 'progress', entityKey: 'k1', fields: activityOp('p1') }); // queueOrder 1

    api.pullResponses.push({
      changes: [
        profileChange('p1', 1, { deleted: true }),
        profileChange('p1', 2, { deleted: false, dataEpoch: 'epoch-2' }),
        profileChange('p1', 3, { deleted: true }),
      ],
      nextCursor: 3,
      hasMore: false,
    });

    await pullPending(api, store);

    // Final revision is a tombstone: confirmed after the confirming pull,
    // boundary = run-start counter (1) -> the pre-boundary op is removed.
    expect(await readAll(store, 'outbox')).toHaveLength(0);
    expect(await store.listRecoveryObservedProfiles()).toEqual(new Set(['p1']));
  });

  it('wipe-marker profile: cached pre-deletion activity is removed once per epoch; ops kept', async () => {
    // CodeRabbit Major: a LIVE profile with progressHistoryWiped (no tombstone)
    // must still get the local activity wipe - otherwise listHistory keeps
    // returning cached pre-deletion history.
    const historyRow = (eventId: string, dataEpoch: string): Record<string, unknown> => ({
      eventId,
      profileId: 'p1',
      mediaType: 'movie',
      tmdbId: 550,
      season: 0,
      episode: 0,
      positionMs: 1,
      durationMs: 10,
      completed: false,
      updatedAt: 1,
      startedAt: 1,
      deviceId: 'dev-1',
      dataEpoch,
    });
    await putRow(store, 'history', historyRow('ev-old', '1')); // stale: epoch < wipe epoch
    await putRow(store, 'history', historyRow('ev-new', '3')); // current epoch: kept
    await store.enqueue({
      entity: 'history',
      entityKey: 'ev-op',
      fields: { eventId: 'ev-op', ...activityOp('p1'), startedAt: 1, deviceId: 'dev-1' },
    });

    api.pullResponses.push({
      changes: [profileChange('p1', 5, { dataEpoch: '3', progressHistoryWiped: true })],
      nextCursor: 5,
      hasMore: false,
    });

    await pullPending(api, store);

    const rows = await readAll<{ eventId: string }>(store, 'history');
    expect(rows.map((r) => r.eventId)).toEqual(['ev-new']);
    expect((await store.getSyncState()).appliedWipeEpochs['p1']).toBe('3');
    expect(await readAll(store, 'outbox')).toHaveLength(1); // unresolved op kept (rule 16)

    // The SAME epoch re-delivered does not re-apply the wipe (once per epoch):
    // a row with an older epoch that appeared after the first wipe survives.
    await putRow(store, 'history', historyRow('ev-late', '1'));
    api.pullResponses.push({
      changes: [profileChange('p1', 6, { dataEpoch: '3', progressHistoryWiped: true })],
      nextCursor: 6,
      hasMore: false,
    });
    await pullPending(api, store);

    const rows2 = await readAll<{ eventId: string }>(store, 'history');
    expect(rows2.map((r) => r.eventId).sort()).toEqual(['ev-late', 'ev-new']);
    expect(await readAll(store, 'outbox')).toHaveLength(1);
  });

  it('a retry assigns its own start counter to a profile FIRST reported by the retry', async () => {
    // CodeRabbit Minor: per-profile recovery boundaries (plan line 197). Run 1
    // reports p1 (boundary = its start counter 0) and fails; the retry FIRST
    // reports p2, so p2 gets the RETRY's start counter (1), not p1's stored
    // boundary (0) - p2's op queued before the retry is cleaned up.
    const basePull = api.pull.bind(api);
    let calls = 0;
    api.pull = async (cursor: number, limit: number): Promise<PullResponse> => {
      calls += 1;
      if (calls === 2) {
        throw new Error('transient network failure');
      }
      return basePull(cursor, limit);
    };
    api.pullResponses.push({
      changes: [profileChange('p1', 5, { deleted: true })],
      nextCursor: 5,
      hasMore: true,
    });
    await expect(pullPending(api, store)).rejects.toThrow('transient network failure');

    // p2's op is queued AFTER run 1 started but BEFORE the retry (queueOrder 1).
    await store.enqueue({ entity: 'progress', entityKey: 'k-p2', fields: activityOp('p2') });

    api.pull = basePull;
    api.pullResponses.push({
      changes: [profileChange('p2', 6, { deleted: true })],
      nextCursor: 6,
      hasMore: false,
    });
    await pullPending(api, store);

    // p2's boundary (1) covers k-p2 (queueOrder 1 <= 1): removed. p1 keeps its
    // stored boundary (no p1 ops exist). Both candidates acknowledged.
    expect(await readAll(store, 'outbox')).toHaveLength(0);
    expect(await store.getPendingTombstoneCleanup()).toBeUndefined();
  });

  it('a completing run with no candidates preserves a candidate another run committed mid-flight', async () => {
    // CodeRabbit Minor: run B commits p1's tombstone + candidate, then fails
    // between pages (its cleanup stays retryable). Run A is mid-flight with NO
    // candidates when B commits; A's completion must not erase B's row.
    const bApi = createFakeApi();
    const bBase = bApi.pull.bind(bApi);
    let bCalls = 0;
    bApi.pull = async (cursor: number, limit: number): Promise<PullResponse> => {
      bCalls += 1;
      if (bCalls === 2) {
        throw new Error('transient network failure');
      }
      return bBase(cursor, limit);
    };
    bApi.pullResponses.push({
      changes: [profileChange('p1', 5, { deleted: true })],
      nextCursor: 5,
      hasMore: true,
    });

    // Run A: mid-flight (inside its own pull request) when B commits and fails.
    const aBase = api.pull.bind(api);
    let injected = false;
    api.pull = async (cursor: number, limit: number): Promise<PullResponse> => {
      if (!injected) {
        injected = true;
        await expect(pullPending(bApi, store)).rejects.toThrow('transient network failure');
      }
      return aBase(cursor, limit);
    };

    // Run A completes: empty terminal page, no candidates of its own -> its
    // acknowledgement writes NOTHING.
    await pullPending(api, store);

    // B's interrupted candidate survives (targeted acknowledgement only).
    expect((await store.getPendingTombstoneCleanup())?.candidates['p1']).toEqual({
      boundary: 0,
      tombstoneSeq: 5,
    });
  });

  it('tombstones first delivered DURING the confirming pass stay pending', async () => {
    // CodeRabbit Major, PR #41 round 9: a confirmation pass confirms ONLY the
    // tombstones pending when the pass BEGAN - a tombstone first delivered
    // during the confirming pull keeps its original boundary until a
    // subsequent pass confirms it (rule 16 follow-up). The run is interrupted
    // right after the deferral to observe the persisted state.
    api.pullResponses.push({
      changes: [profileChange('p1', 1, { deleted: true })],
      nextCursor: 1,
      hasMore: false,
    });

    // Round 2 (confirming pass): delivers a NEW tombstone p2, terminal.
    api.pullResponses.push({
      changes: [profileChange('p2', 2, { deleted: true })],
      nextCursor: 2,
      hasMore: false,
    });

    // Round 3 (follow-up for p2): transient failure BEFORE any further write.
    const basePull = api.pull.bind(api);
    let calls = 0;
    api.pull = async (cursor: number, limit: number): Promise<PullResponse> => {
      calls += 1;
      if (calls === 3) {
        throw new Error('transient network failure');
      }
      return basePull(cursor, limit);
    };
    await expect(pullPending(api, store)).rejects.toThrow('transient network failure');

    // p1 (pending at the confirming pass start) was confirmed and acked;
    // p2 (first delivered DURING that pass) stays pending with its original
    // boundary - a retry confirms it from the new terminal cursor.
    expect((await store.getPendingTombstoneCleanup())?.candidates).toEqual({
      p2: { boundary: 0, tombstoneSeq: 2 },
    });
  });

  it('a tombstone delivered on a MID-PAGE of the confirming pass stays pending (snapshot at pass start)', async () => {
    // CodeRabbit follow-up, PR #41 round 9: the pass snapshot is taken ONCE
    // when confirming flips - a tombstone first delivered on a page with
    // hasMore=true (NOT the terminal page) of the confirming pull also stays
    // pending, and its queued ops are NOT cleaned by this pass.
    await store.enqueue({ entity: 'progress', entityKey: 'k-q', fields: activityOp('p2') }); // queueOrder 1 == run-start counter

    // Round 1: tombstone p1, terminal.
    api.pullResponses.push({
      changes: [profileChange('p1', 1, { deleted: true })],
      nextCursor: 1,
      hasMore: false,
    });
    // Round 2 (confirming pass, MID-PAGE): tombstone p2 delivered with
    // hasMore=true - NOT in the pass-start snapshot.
    api.pullResponses.push({
      changes: [profileChange('p2', 2, { deleted: true })],
      nextCursor: 2,
      hasMore: true,
    });
    // Round 3 (terminal of the pass): p1 confirmed+acked; p2 deferred.
    api.pullResponses.push({ changes: [], nextCursor: 2, hasMore: false });
    // Round 4 (next pass for p2): interrupted before any further write.
    const basePull = api.pull.bind(api);
    let calls = 0;
    api.pull = async (cursor: number, limit: number): Promise<PullResponse> => {
      calls += 1;
      if (calls === 4) {
        throw new Error('transient network failure');
      }
      return basePull(cursor, limit);
    };
    await expect(pullPending(api, store)).rejects.toThrow('transient network failure');

    // p2 stays pending with its original identity; its queued op is KEPT
    // (the deferring pass must not clean it - a confirmation would have
    // removed it: queueOrder 1 <= boundary 1).
    expect((await store.getPendingTombstoneCleanup())?.candidates).toEqual({
      p2: { boundary: 1, tombstoneSeq: 2 },
    });
    expect(await readAll(store, 'outbox')).toHaveLength(1);
  });

  it('revival + re-deletion DURING a confirming pass defers the new tombstone (identity snapshot)', async () => {
    // CodeRabbit follow-up, PR #41 round 11: the pass snapshot compares the
    // candidate IDENTITY {boundary, tombstoneSeq}, not just the profile ID -
    // a revival + new tombstone during the pass produces a NEW identity that
    // needs its own follow-up pull (a revival committed after the terminal
    // response would otherwise be missed).
    await store.enqueue({ entity: 'progress', entityKey: 'k1', fields: activityOp('p1') }); // queueOrder 1 == run-start counter 1

    // Round 1: tombstone p1 seq 1, terminal -> candidate {boundary 1, seq 1}.
    api.pullResponses.push({
      changes: [profileChange('p1', 1, { deleted: true })],
      nextCursor: 1,
      hasMore: false,
    });
    // Round 2 (confirming pass, MID-PAGE): revival of p1 (seq 2), hasMore=true.
    api.pullResponses.push({
      changes: [profileChange('p1', 2, { deleted: false, dataEpoch: 'e2' })],
      nextCursor: 2,
      hasMore: true,
    });
    // Round 3 (terminal of the pass): NEW tombstone p1 seq 3 -> identity
    // {boundary 1, seq 3} differs from the pass-start snapshot -> deferred.
    api.pullResponses.push({
      changes: [profileChange('p1', 3, { deleted: true })],
      nextCursor: 3,
      hasMore: false,
    });
    // Round 4 (follow-up pass for the new tombstone): interrupted before any
    // further write.
    const basePull = api.pull.bind(api);
    let calls = 0;
    api.pull = async (cursor: number, limit: number): Promise<PullResponse> => {
      calls += 1;
      if (calls === 4) {
        throw new Error('transient network failure');
      }
      return basePull(cursor, limit);
    };
    await expect(pullPending(api, store)).rejects.toThrow('transient network failure');

    // The new tombstone stays pending with its own identity; its op is KEPT
    // (a confirmation of the stale identity would have removed it:
    // queueOrder 1 <= boundary 1).
    expect((await store.getPendingTombstoneCleanup())?.candidates).toEqual({
      p1: { boundary: 1, tombstoneSeq: 3 },
    });
    expect(await readAll(store, 'outbox')).toHaveLength(1);
  });

  it('revival + re-deletion on the SAME page reconciles the candidate identity (deferred)', async () => {
    // CodeRabbit follow-up, PR #41 round 12: the page reports only the FINAL
    // revision per profile, so a revival + new tombstone ON ONE PAGE must
    // replace the in-memory identity (the committed merge already replaced
    // it). The confirming pass compares identities and DEFERS the new
    // tombstone - the run must not return as if it confirmed the stale one.
    await store.enqueue({ entity: 'progress', entityKey: 'k1', fields: activityOp('p1') }); // queueOrder 1 == run-start counter 1

    // Round 1: tombstone p1 seq 5, terminal -> candidate {boundary 1, seq 5}.
    api.pullResponses.push({
      changes: [profileChange('p1', 5, { deleted: true })],
      nextCursor: 5,
      hasMore: false,
    });
    // Round 2 (confirming pass, MID-PAGE): revival seq 6 AND new tombstone
    // seq 7 on the SAME page (hasMore=true) -> identity becomes {1, 7}.
    api.pullResponses.push({
      changes: [
        profileChange('p1', 6, { deleted: false, dataEpoch: 'e2' }),
        profileChange('p1', 7, { deleted: true }),
      ],
      nextCursor: 7,
      hasMore: true,
    });
    // Round 3 (terminal of the pass): identity {1, 7} differs from the
    // pass-start snapshot {1, 5} -> deferred, no cleanup attempted.
    api.pullResponses.push({ changes: [], nextCursor: 7, hasMore: false });
    // Round 4 (follow-up pass for the new tombstone): interrupted. WITHOUT
    // the reconciliation the run would have RETURNED at round 3 (stale
    // identity rejected by the store), so the rejection proves the deferral.
    const basePull = api.pull.bind(api);
    let calls = 0;
    api.pull = async (cursor: number, limit: number): Promise<PullResponse> => {
      calls += 1;
      if (calls === 4) {
        throw new Error('transient network failure');
      }
      return basePull(cursor, limit);
    };
    await expect(pullPending(api, store)).rejects.toThrow('transient network failure');

    // The new tombstone stays pending with its reconciled identity; its op
    // is KEPT (queueOrder 1 <= boundary 1 - a confirmation would remove it).
    expect((await store.getPendingTombstoneCleanup())?.candidates).toEqual({
      p1: { boundary: 1, tombstoneSeq: 7 },
    });
    expect(await readAll(store, 'outbox')).toHaveLength(1);
  });

  it('overlapping pulls delivering the same tombstone keep the FIRST boundary (seq identity)', async () => {
    // CodeRabbit follow-up, PR #41 round 9: two tombstones of one profile can
    // share a boundary - the tombstone seq is the candidate's identity. Run A
    // commits p1's tombstone (seq 5, boundary 0) and fails; the op is queued
    // AFTER run A, then the retry re-delivers the SAME tombstone (seq 5) with
    // a LATER run-start counter: the persisted boundary (0) must NOT widen,
    // so the op (queueOrder 1) survives the cleanup.

    // Run A: tombstone delivered (start counter 0), then a transient failure.
    api.pullResponses.push({
      changes: [profileChange('p1', 5, { deleted: true })],
      nextCursor: 5,
      hasMore: true,
    });
    const aBase = api.pull.bind(api);
    let aCalls = 0;
    api.pull = async (cursor: number, limit: number): Promise<PullResponse> => {
      aCalls += 1;
      if (aCalls === 2) {
        throw new Error('transient network failure');
      }
      return aBase(cursor, limit);
    };
    await expect(pullPending(api, store)).rejects.toThrow('transient network failure');
    expect((await store.getPendingTombstoneCleanup())?.candidates).toEqual({
      p1: { boundary: 0, tombstoneSeq: 5 },
    });

    // The op is queued between the runs (queueOrder 1).
    await store.enqueue({ entity: 'progress', entityKey: 'k1', fields: activityOp('p1') });

    // Retry: the SAME tombstone (seq 5) re-delivered; the retry's start
    // counter is 1, but the same-seq identity keeps boundary 0 (first wins).
    api.pull = aBase;
    api.pullResponses.push({
      changes: [profileChange('p1', 5, { deleted: true })],
      nextCursor: 5,
      hasMore: false,
    });
    await pullPending(api, store);

    // Cleanup cutoff = 0 (NOT the retry's 1): the op (queueOrder 1) survives;
    // the candidate is acknowledged with its exact identity.
    expect(await readAll(store, 'outbox')).toHaveLength(1);
    expect(await store.getPendingTombstoneCleanup()).toBeUndefined();
  });

  it('huge wipe epochs (above 2^53) compare numerically as decimal strings', async () => {
    // CodeRabbit Minor, PR #41 round 9: Number loses precision above 2^53 -
    // two consecutive epochs round to the SAME Number value, which could skip
    // a newer wipe or keep a stale row.
    const historyRow = (eventId: string, dataEpoch: string): Record<string, unknown> => ({
      eventId,
      profileId: 'p1',
      mediaType: 'movie',
      tmdbId: 550,
      season: 0,
      episode: 0,
      positionMs: 1,
      durationMs: 10,
      completed: false,
      updatedAt: 1,
      startedAt: 1,
      deviceId: 'dev-1',
      dataEpoch,
    });
    await putRow(store, 'history', historyRow('ev-a', '9007199254740991')); // 2^53-1: stale
    await putRow(store, 'history', historyRow('ev-b', '9007199254740993')); // 2^53+1: current

    // Round 1: marker epoch 2^53 removes ev-a (2^53-1 < 2^53) and keeps ev-b.
    api.pullResponses.push({
      changes: [profileChange('p1', 1, { dataEpoch: '9007199254740992', progressHistoryWiped: true })],
      nextCursor: 1,
      hasMore: false,
    });
    await pullPending(api, store);
    expect((await readAll<{ eventId: string }>(store, 'history')).map((r) => r.eventId)).toEqual([
      'ev-b',
    ]);

    // Round 2: marker epoch 2^53+1 is NEWER than the applied 2^53 numerically
    // (under Number both round to 2^53 and the wipe would be skipped): ev-c
    // sits EXACTLY at 2^53 - the precision boundary CodeRabbit asked for -
    // and ev-d is older still; both must be removed.
    await putRow(store, 'history', historyRow('ev-c', '9007199254740992')); // 2^53
    await putRow(store, 'history', historyRow('ev-d', '9007199254740991')); // 2^53-1
    api.pullResponses.push({
      changes: [profileChange('p1', 2, { dataEpoch: '9007199254740993', progressHistoryWiped: true })],
      nextCursor: 2,
      hasMore: false,
    });
    await pullPending(api, store);

    expect((await readAll<{ eventId: string }>(store, 'history')).map((r) => r.eventId)).toEqual([
      'ev-b',
    ]);
    expect((await store.getSyncState()).appliedWipeEpochs['p1']).toBe('9007199254740993');
  });

  it('rebinding during the confirming-cleanup isProfileDeleted await rejects before writing B', async () => {
    // CodeRabbit Major, PR #41 round 9: after the isProfileDeleted await the
    // cleanup re-asserts the account binding - a stale run never deletes the
    // NEW account's ops.
    api.pullResponses.push({
      changes: [profileChange('p1', 1, { deleted: true })],
      nextCursor: 1,
      hasMore: false,
    });

    const baseIsDeleted = store.isProfileDeleted.bind(store);
    store.isProfileDeleted = async (profileId: string): Promise<boolean> => {
      const result = await baseIsDeleted(profileId);
      await store.init('acc2'); // rebind DURING the confirming pass
      await store.enqueue({ entity: 'progress', entityKey: 'kb', fields: activityOp('p1') }); // B's op
      return result;
    };

    await expect(pullPending(api, store)).rejects.toMatchObject({ code: 'ACCOUNT_REBOUND' });

    // B's data is untouched: the stale run was rejected before its writes.
    expect(await readAll<Record<string, unknown>>(store, 'outbox')).toHaveLength(1);
  });
});
