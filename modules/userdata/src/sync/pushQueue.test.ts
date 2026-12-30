/**
 * Task 3.1: push queue with idempotent result handling.
 *
 * Spec authority: docs/knowledge/06-Backend/User Data and Sync.md
 * («Контракт /v1/sync/*», правила 2, 3, 11, 15, 16; «Прогресс/история»:
 * progress/history ops carry the profile dataEpoch - fixtures below set it).
 */

import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it } from 'vitest';
import { UserDataError } from '../errors.js';
import { UserDataStore } from '../store.js';
import type { PushSnapshot } from '../store.js';
import type {
  OutboxOp,
  Progress,
  PushRequest,
  PushResponse,
  PushTransportOptions,
  SyncApi,
  Torrent,
} from '../types.js';
import { pushPending } from './pushQueue.js';
import { SyncServerSim } from './simServer.testutil.js';

/** UUID-shaped device id for the two-device register-contract test (Task 3). */
const DEVICE_B = '019b8f3a-9abc-7def-8123-456789abcdef';

interface FakeSyncApi extends SyncApi {
  pushCalls: PushRequest[];
  /** Transport options seen by each push call (ADR-030 phase 3 X-Client-Version). */
  pushOptsCalls: Array<PushTransportOptions | undefined>;
  respondWith: (req: PushRequest) => PushResponse;
  failWith: Error | null;
  /** Runs INSIDE the push request, before the response/throw. */
  onPushCall: (() => Promise<void>) | null;
}

function createFakeApi(): FakeSyncApi {
  const api: FakeSyncApi = {
    pushCalls: [],
    pushOptsCalls: [],
    respondWith: () => ({ results: [], cursor: 0 }),
    failWith: null,
    onPushCall: null,
    async push(req, opts) {
      api.pushCalls.push(req);
      api.pushOptsCalls.push(opts);
      // Concurrent-commit simulation: the hook runs while the request is in
      // flight, before the response (or the throw) is delivered.
      await api.onPushCall?.();
      if (api.failWith !== null) {
        throw api.failWith;
      }
      return api.respondWith(req);
    },
    async pull() {
      throw new Error('pull is not used by task 3.1');
    },
    async bootstrap() {
      throw new Error('bootstrap is not used by task 3.1');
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

function allApplied(req: PushRequest, seq = 1): PushResponse {
  return {
    results: req.ops.map((op) => ({ opId: op.opId, status: 'applied' as const, seq })),
    cursor: seq,
  };
}

describe('push queue (task 3.1: idempotent push)', () => {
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

  it('sends 3 ops in ONE push; applied -> ack and remove from outbox; wire shape strips local metadata', async () => {
    await store.enqueue({
      entity: 'watchlist',
      entityKey: '["p1","movie",1]',
      fields: { profileId: 'p1', mediaType: 'movie', tmdbId: 1, addedAt: 10 },
    });
    await store.enqueue({
      entity: 'watchlist',
      entityKey: '["p1","movie",2]',
      fields: { profileId: 'p1', mediaType: 'movie', tmdbId: 2, addedAt: 11 },
    });
    await store.enqueue({
      entity: 'ratings',
      entityKey: '["p1","movie",3]',
      fields: { profileId: 'p1', mediaType: 'movie', tmdbId: 3, rating: 8 },
    });
    api.respondWith = (req) => allApplied(req, 7);

    const outcome = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });

    expect(api.pushCalls).toHaveLength(1);
    const req = api.pushCalls[0]!;
    expect(req.deviceId).toBe('dev-1');
    expect(req.cursor).toBe(0);
    expect(req.ops).toHaveLength(3);
    for (const wire of req.ops) {
      // Device-local push metadata never leaves the device.
      expect(wire).not.toHaveProperty('queueOrder');
      expect(wire).not.toHaveProperty('attempts');
      expect(wire).not.toHaveProperty('nextAttemptAt');
      expect(wire).not.toHaveProperty('hold');
      expect(wire).not.toHaveProperty('userSaved');
      expect(wire).not.toHaveProperty('lastError');
      expect(wire).not.toHaveProperty('createdAt');
    }
    expect(outcome.pushed).toBe(3);
    expect(outcome.applied).toEqual(['op-1', 'op-2', 'op-3']);
    expect(await readAll(store, 'outbox')).toHaveLength(0);
  });

  it('conflict -> applies the server state locally and removes the op', async () => {
    await store.putProgress({
      profileId: 'p1',
      mediaType: 'movie',
      tmdbId: 550,
      season: 0,
      episode: 0,
      positionMs: 100,
      durationMs: 1000,
      completed: false,
      dataEpoch: 'epoch-1',
      updatedAt: 1,
    });
    api.respondWith = (req) => ({
      results: [
        {
          opId: req.ops[0]!.opId,
          status: 'conflict',
          server: {
            profileId: 'p1',
            mediaType: 'movie',
            tmdbId: 550,
            season: 0,
            episode: 0,
            positionMs: 900,
            durationMs: 1000,
            completed: true,
            updatedAt: 500,
          },
        },
      ],
      cursor: 3,
    });

    const outcome = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });

    expect(outcome.conflicts).toEqual(['op-1']);
    const rows = await readAll<Progress>(store, 'progress');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.positionMs).toBe(900);
    expect(rows[0]!.completed).toBe(true);
    expect(await readAll(store, 'outbox')).toHaveLength(0);
    // The informational push cursor must NOT move the safe pull cursor.
    expect(await store.getCursor()).toBe(0);
  });

  it('TORRENT_METADATA_MISMATCH on a local-divergence op: the snapshot is the NESTED attempt, not the preserved top level', async () => {
    // A local-divergence op carries the PRESERVED metadata at the top level
    // and the device's actual attempt nested in conflictingMetadata (the
    // upsert conflict branch). When the server raises MISMATCH for it, the
    // persisted snapshot MUST be the nested attempt - a top-level rebuild
    // would offer keepLocal the preserved ORIGINAL (CodeRabbit Major, PR #52).
    const infohash = 'a'.repeat(40);
    await store.enqueue({
      entity: 'torrent',
      entityKey: infohash,
      fields: {
        infohash,
        title: 'Preserved',
        sizeBytes: 100,
        addedAt: 1,
        lastUsedAt: 2,
        metadataConflict: true,
        // The actual local attempt, nested by upsertTorrent's conflict branch.
        conflictingMetadata: { title: 'Attempted', sizeBytes: 999 },
      },
      intent: 'update',
    });
    api.respondWith = (req) => ({
      results: [
        {
          opId: req.ops[0]!.opId,
          status: 'conflict',
          code: 'TORRENT_METADATA_MISMATCH',
          server: {
            infohash,
            title: 'Server',
            sizeBytes: 50,
            addedAt: 1,
            lastUsedAt: 3,
            metadataConflict: true,
            seq: 7,
          },
        },
      ],
      cursor: 7,
    });

    const outcome = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });

    expect(outcome.conflicts).toEqual(['op-1']);
    const rows = await readAll<Torrent>(store, 'torrents');
    expect(rows).toHaveLength(1);
    // The NESTED attempt is the snapshot, not the preserved top-level title.
    expect(rows[0]!.conflictingMetadata).toEqual({ title: 'Attempted', sizeBytes: 999 });
    expect(rows[0]!.metadataConflict).toBe(true);
    expect(rows[0]!.seq).toBe(7);
    // Provenance (CodeRabbit Minor, PR #52): the server raised the flag.
    expect(rows[0]!.conflictOrigin).toBe('server');
  });

  it('a conflict response carrying a flagged server row stamps server provenance (rule-3 path)', async () => {
    // Any torrent conflict whose server state carries metadataConflict=true
    // is server-raised (the server owns the flag) - the discriminator is
    // stamped even when the conflict is NOT a MISMATCH (a rule-3 conflict on
    // a revival op delivering a flagged row) and no snapshot is invented.
    const infohash = 'b'.repeat(40);
    await store.enqueue({
      entity: 'torrent',
      entityKey: infohash,
      fields: { infohash, title: 'Revived', sizeBytes: 10, addedAt: 1, lastUsedAt: 2 },
      intent: 'add',
      revive: true,
      baseSeq: 3,
    });
    api.respondWith = (req) => ({
      results: [
        {
          opId: req.ops[0]!.opId,
          status: 'conflict',
          server: {
            infohash,
            title: 'Server',
            sizeBytes: 20,
            addedAt: 1,
            lastUsedAt: 4,
            metadataConflict: true,
            seq: 9,
          },
        },
      ],
      cursor: 9,
    });

    const outcome = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });

    expect(outcome.conflicts).toEqual(['op-1']);
    const rows = await readAll<Torrent>(store, 'torrents');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.metadataConflict).toBe(true);
    expect(rows[0]!.conflictOrigin).toBe('server');
    expect(rows[0]!.conflictingMetadata).toBeUndefined(); // no snapshot invented
    expect(rows[0]!.seq).toBe(9);
  });

  it('conflict on a userSaved op (profile recovery, rule 16) -> op stays for explicit resolution', async () => {
    await store.enqueue({
      entity: 'watchlist',
      entityKey: '["p1","movie",7]',
      fields: { profileId: 'p1', mediaType: 'movie', tmdbId: 7, addedAt: 5 },
      userSaved: true,
    });
    api.respondWith = (req) => ({
      results: [
        {
          opId: req.ops[0]!.opId,
          status: 'conflict',
          server: { profileId: 'p1', mediaType: 'movie', tmdbId: 7, addedAt: 99 },
        },
      ],
      cursor: 1,
    });

    const outcome = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });

    expect(outcome.deferred).toEqual(['op-1']);
    const ops = await readAll<OutboxOp>(store, 'outbox');
    expect(ops).toHaveLength(1);
    expect(ops[0]!.userSaved).toBe(true);
    // The server value was NOT applied and the op was NOT removed.
    expect(await readAll(store, 'watchlist')).toHaveLength(0);
  });

  it('rejected PROFILE_VISIBLE_REQUIRES_CONSENT -> durable hold; token attaches; then pushed with consentToken', async () => {
    await store.enqueue({
      entity: 'progress',
      entityKey: '["p1","movie",1,0,0]',
      fields: {
        profileId: 'p1',
        mediaType: 'movie',
        tmdbId: 1,
        season: 0,
        episode: 0,
        positionMs: 1,
        durationMs: 10,
        completed: false,
        updatedAt: 1,
      },
      profileDataEpoch: 'epoch-1',
    });
    let phase = 0;
    api.respondWith = (req) => {
      if (phase === 0) {
        return {
          results: [
            {
              opId: req.ops[0]!.opId,
              status: 'rejected' as const,
              code: 'PROFILE_VISIBLE_REQUIRES_CONSENT',
            },
          ],
          cursor: 0,
        };
      }
      return allApplied(req, 2);
    };

    const held = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });
    expect(held.held).toEqual([{ opId: 'op-1', hold: 'consent' }]);
    const heldOps = await readAll<OutboxOp>(store, 'outbox');
    expect(heldOps[0]!.hold).toBe('consent');

    // Held ops are not retried until resolved.
    const skipped = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });
    expect(skipped.pushed).toBe(0);
    expect(api.pushCalls).toHaveLength(1);

    // User confirmed visibility -> token from POST /v1/sync/consent attaches.
    await store.attachConsentToken('op-1', 'tok-abc');
    phase = 1;
    const done = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });
    expect(api.pushCalls).toHaveLength(2);
    expect(api.pushCalls[1]!.ops[0]!.consentToken).toBe('tok-abc');
    expect(done.applied).toEqual(['op-1']);
    expect(await readAll(store, 'outbox')).toHaveLength(0);
  });

  it('rejected PROFILE_DATA_STALE_EPOCH after a recovery boundary -> hold for the explicit keep/discard choice', async () => {
    await store.recordRecoveryBoundary(); // boundary = 1 (queueCounter 0 + 1)
    // The keep approval binds to the profile generation observed at approval:
    // the fixture carries the profile row with its epoch (CodeRabbit Major,
    // PR #41 round 14 - a keep without a known generation stays held).
    await putRow(store, 'profiles', {
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      createdAt: 1,
      dataEpoch: 'epoch-1',
    });
    await store.putProgress({
      profileId: 'p1',
      mediaType: 'movie',
      tmdbId: 550,
      season: 0,
      episode: 0,
      positionMs: 100,
      durationMs: 1000,
      completed: false,
      dataEpoch: 'epoch-1',
      updatedAt: 1,
    }); // queueOrder 1 -> written AFTER the boundary
    api.respondWith = (req) => ({
      results: [
        {
          opId: req.ops[0]!.opId,
          status: 'rejected' as const,
          code: 'PROFILE_DATA_STALE_EPOCH',
        },
      ],
      cursor: 0,
    });

    const outcome = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });
    expect(outcome.held).toEqual([{ opId: 'op-1', hold: 'staleEpoch' }]);
    expect((await readAll<OutboxOp>(store, 'outbox'))[0]!.hold).toBe('staleEpoch');

    // Explicit user choice: keep -> op stays pushable, marked userSaved.
    await store.resolveHeldOp('op-1', 'keep');
    const kept = await readAll<OutboxOp>(store, 'outbox');
    expect(kept[0]!.hold).toBeUndefined();
    expect(kept[0]!.userSaved).toBe(true);

    // And discard removes it.
    await store.resolveHeldOp('op-1', 'discard');
    expect(await readAll(store, 'outbox')).toHaveLength(0);
  });

  it('rejected PROFILE_DATA_STALE_EPOCH before a recovery boundary with a confirmed tombstone -> op dropped', async () => {
    await store.putProgress({
      profileId: 'p1',
      mediaType: 'movie',
      tmdbId: 550,
      season: 0,
      episode: 0,
      positionMs: 100,
      durationMs: 1000,
      completed: false,
      dataEpoch: 'epoch-1',
      updatedAt: 1,
    }); // queueOrder 1
    // The deletion was confirmed and observed locally (tombstone row).
    const tx = store.database.db.transaction('progress', 'readwrite');
    tx.objectStore('progress').put({
      profileId: 'p1',
      mediaType: 'movie',
      tmdbId: 550,
      season: 0,
      episode: 0,
      positionMs: 100,
      durationMs: 1000,
      completed: false,
      updatedAt: 1,
      deleted: true,
    });
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    // Recovery pull boundary: ops with queueOrder < 2 are pre-recovery.
    await store.recordRecoveryBoundary();
    api.respondWith = (req) => ({
      results: [
        {
          opId: req.ops[0]!.opId,
          status: 'rejected' as const,
          code: 'PROFILE_DATA_STALE_EPOCH',
        },
      ],
      cursor: 0,
    });

    const outcome = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });
    expect(outcome.staleDropped).toEqual(['op-1']);
    expect(await readAll(store, 'outbox')).toHaveLength(0);
    // The tombstone stays.
    const rows = await readAll<Progress>(store, 'progress');
    expect(rows[0]!.deleted).toBe(true);
  });

  it('rejected PROFILE_DATA_STALE_EPOCH before a boundary WITHOUT a tombstone -> hold (explicit choice)', async () => {
    await store.putProgress({
      profileId: 'p1',
      mediaType: 'movie',
      tmdbId: 550,
      season: 0,
      episode: 0,
      positionMs: 100,
      durationMs: 1000,
      completed: false,
      dataEpoch: 'epoch-1',
      updatedAt: 1,
    });
    await store.recordRecoveryBoundary(); // boundary = 2 -> op queueOrder 1 is pre-recovery
    api.respondWith = (req) => ({
      results: [
        {
          opId: req.ops[0]!.opId,
          status: 'rejected' as const,
          code: 'PROFILE_DATA_STALE_EPOCH',
        },
      ],
      cursor: 0,
    });

    const outcome = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });
    expect(outcome.held).toEqual([{ opId: 'op-1', hold: 'staleEpoch' }]);
    expect(outcome.staleDropped).toEqual([]);
    expect(await readAll(store, 'outbox')).toHaveLength(1);
  });

  it('other rejected codes -> op removed with a persisted reason log', async () => {
    await store.enqueue({
      entity: 'lists',
      entityKey: 'list-1',
      fields: { listId: 'list-1', profileId: 'p1', name: 'Watched', createdAt: 1 },
    });
    api.respondWith = (req) => ({
      results: [
        { opId: req.ops[0]!.opId, status: 'rejected' as const, code: 'ENTITY_NOT_FOUND' },
      ],
      cursor: 0,
    });

    const outcome = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });
    expect(outcome.rejected).toEqual([{ opId: 'op-1', code: 'ENTITY_NOT_FOUND' }]);
    expect(await readAll(store, 'outbox')).toHaveLength(0);

    const log = await store.listRejectedLog();
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      opId: 'op-1',
      entity: 'lists',
      entityKey: 'list-1',
      code: 'ENTITY_NOT_FOUND',
    });
  });

  it('network failure -> ops stay, attempts++, exponential backoff; window respected; success clears', async () => {
    await store.enqueue({
      entity: 'watchlist',
      entityKey: '["p1","movie",1]',
      fields: { profileId: 'p1', mediaType: 'movie', tmdbId: 1, addedAt: 10 },
    });
    api.failWith = new Error('network down');
    const opts = {
      store,
      api,
      deviceId: 'dev-1',
      now: nowFn,
      backoffMs: 1000,
      maxBackoffMs: 2500,
    };

    // Attempt 1 at t=1000 -> backoff 1000 (next allowed 2000).
    const first = await pushPending(opts);
    expect(first.networkError).toBe(true);
    let op = (await readAll<OutboxOp>(store, 'outbox'))[0]!;
    expect(op.attempts).toBe(1);
    expect(op.nextAttemptAt).toBe(2000);

    // t=1500: inside the backoff window -> nothing sent.
    now = 1500;
    const skipped = await pushPending(opts);
    expect(skipped.pushed).toBe(0);
    expect(skipped.networkError).toBe(false);
    expect(api.pushCalls).toHaveLength(1);

    // t=2000: attempt 2 -> backoff doubles to 2000 (next allowed 4000).
    now = 2000;
    await pushPending(opts);
    op = (await readAll<OutboxOp>(store, 'outbox'))[0]!;
    expect(op.attempts).toBe(2);
    expect(op.nextAttemptAt).toBe(4000);

    // t=4000: attempt 3 -> capped at 2500 (next allowed 6500).
    now = 4000;
    await pushPending(opts);
    op = (await readAll<OutboxOp>(store, 'outbox'))[0]!;
    expect(op.attempts).toBe(3);
    expect(op.nextAttemptAt).toBe(6500);

    // t=6500: attempt 4 -> cap holds (next allowed 9000).
    now = 6500;
    await pushPending(opts);
    op = (await readAll<OutboxOp>(store, 'outbox'))[0]!;
    expect(op.attempts).toBe(4);
    expect(op.nextAttemptAt).toBe(9000);

    // Recovery: the next attempt succeeds and the op is acked.
    now = 9000;
    api.failWith = null;
    api.respondWith = (req) => allApplied(req, 1);
    const done = await pushPending(opts);
    expect(done.networkError).toBe(false);
    expect(done.applied).toEqual(['op-1']);
    expect(api.pushCalls).toHaveLength(5);
    expect(await readAll(store, 'outbox')).toHaveLength(0);
  });

  // Wipe generation (ADR-029): push carries the stored generation, and a 409
  // FULL_RESYNC_REQUIRED is a RESYNC SIGNAL, not a network error: the ops
  // keep their attempts/backoff state (the pull phase of the same round
  // bootstraps; the next round re-pushes with the refreshed generation).

  it('push carries the stored wipe generation', async () => {
    await store.setGeneration(2);
    await store.enqueue({
      entity: 'watchlist',
      entityKey: '["p1","movie",1]',
      fields: { profileId: 'p1', mediaType: 'movie', tmdbId: 1, addedAt: 10 },
    });

    await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });

    expect(api.pushCalls).toHaveLength(1);
    expect(api.pushCalls[0]!.generation).toBe(2);
  });

  it('409 FULL_RESYNC_REQUIRED is a resync signal: ops stay WITHOUT backoff inflation', async () => {
    await store.enqueue({
      entity: 'watchlist',
      entityKey: '["p1","movie",1]',
      fields: { profileId: 'p1', mediaType: 'movie', tmdbId: 1, addedAt: 10 },
    });
    api.failWith = new UserDataError('FULL_RESYNC_REQUIRED', 'generation mismatch');

    const outcome = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });

    expect(outcome.resyncRequired).toBe(true);
    expect(outcome.networkError).toBe(false);
    expect(outcome.pushed).toBe(1);
    // The ops are untouched: no attempts/backoff inflation - a resync is not
    // a network failure, so the next round re-pushes immediately after the
    // bootstrap instead of waiting out an exponential window.
    const ops = await readAll<OutboxOp>(store, 'outbox');
    expect(ops).toHaveLength(1);
    expect(ops[0]!.attempts).toBeUndefined();
    expect(ops[0]!.nextAttemptAt).toBeUndefined();
  });

  // Atomic push snapshot (Greptile P1, PR #48): the batch, cursor and wipe
  // generation of one push round must describe ONE moment. A wipe committed
  // by another sync consumer after the snapshot read used to be able to pair
  // PRE-wipe ops with the POST-wipe generation once the round read the three
  // values separately - the server gate (which only compares generations)
  // would accept the mixed batch and resurrect wiped rows.

  it('a wipe landing after the snapshot read cannot produce a mixed batch', async () => {
    await store.enqueue({
      entity: 'watchlist',
      entityKey: '["p1","movie",8]',
      fields: { profileId: 'p1', mediaType: 'movie', tmdbId: 8, addedAt: 11 },
    });
    // The snapshot read completes with the PRE-wipe state, THEN the wipe
    // commits: the round still travels with the snapshot's OWN generation and
    // cursor (the server would 409 the pre-wipe batch), never a torn mix.
    // Greptile P2 (PR #48 round 2): the hook overrides the method the round
    // ACTUALLY calls (readPushSnapshot), and the wipe is asserted committed
    // before the request is checked - a dead override would pass vacuously.
    const originalSnapshot = store.readPushSnapshot.bind(store);
    store.readPushSnapshot = async (limit: number): Promise<PushSnapshot> => {
      const snapshot = await originalSnapshot(limit);
      await store.setGeneration(1);
      await store.setCursor(0);
      return snapshot;
    };
    api.respondWith = (req) => allApplied(req);

    const outcome = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });

    // The simulated wipe actually committed before the request went out.
    expect(await store.getGeneration()).toBe(1);
    expect(outcome.applied).toEqual(['op-1']);
    expect(api.pushCalls).toHaveLength(1);
    expect(api.pushCalls[0]!.generation).toBe(0); // the snapshot's own generation
    expect(api.pushCalls[0]!.cursor).toBe(0);
  });

  it('a concurrent re-key between snapshot and wire keeps the stale op OFF the batch (CodeRabbit Major PR #55)', async () => {
    // Two watchlist ops under unknown profiles (never gated: a missing profile
    // row is not re-keyable). op-a will be re-keyed AWAY by a "concurrent
    // reconciliation"; op-b stays.
    await store.enqueue({
      entity: 'watchlist',
      entityKey: '["p1","movie",8]',
      fields: { profileId: 'p1', mediaType: 'movie', tmdbId: 8, addedAt: 11 },
      opId: 'op-a',
    });
    await store.enqueue({
      entity: 'watchlist',
      entityKey: '["p2","movie",9]',
      fields: { profileId: 'p2', mediaType: 'movie', tmdbId: 9, addedAt: 12 },
      opId: 'op-b',
    });
    // The snapshot read completes with op-a + op-b, THEN a concurrent map
    // re-keys op-a away: it leaves the outbox (fresh identity) before the wire.
    const originalSnapshot = store.readPushSnapshot.bind(store);
    store.readPushSnapshot = async (limit: number): Promise<PushSnapshot> => {
      const snapshot = await originalSnapshot(limit);
      await store.ackOps(['op-a']); // op-a leaves the outbox between snapshot and wire
      return snapshot;
    };
    api.respondWith = (req) => allApplied(req);

    const outcome = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });

    // The liveness re-check filters the stale op-a out of the batch: only op-b
    // goes on the wire. The stale snapshot is NEVER sent under op-a's old id.
    expect(api.pushCalls).toHaveLength(1);
    expect(api.pushCalls[0]!.ops.map((op) => op.opId)).toEqual(['op-b']);
    expect(outcome.applied).toEqual(['op-b']);
  });

  it('a wipe landing while the push is in flight: the request carries the snapshot generation and 409s without touching the ops', async () => {
    await store.enqueue({
      entity: 'watchlist',
      entityKey: '["p1","movie",8]',
      fields: { profileId: 'p1', mediaType: 'movie', tmdbId: 8, addedAt: 11 },
    });
    // The wipe commits while the push request is in flight; the server (now
    // post-wipe) rejects the pre-wipe batch with 409.
    api.onPushCall = async () => {
      await store.setGeneration(1);
      await store.setCursor(0);
    };
    api.failWith = new UserDataError('FULL_RESYNC_REQUIRED', 'generation mismatch');

    const outcome = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });

    expect(outcome.resyncRequired).toBe(true);
    expect(outcome.networkError).toBe(false);
    expect(api.pushCalls[0]!.generation).toBe(0); // snapshot generation, not 1
    // The ops stay for the post-bootstrap round: no backoff inflation.
    const ops = await readAll<OutboxOp>(store, 'outbox');
    expect(ops).toHaveLength(1);
    expect(ops[0]!.attempts).toBeUndefined();
  });

  it('batchSize caps one push; the remainder waits for the next push', async () => {
    for (let i = 1; i <= 3; i += 1) {
      await store.enqueue({
        entity: 'watchlist',
        entityKey: `["p1","movie",${i}]`,
        fields: { profileId: 'p1', mediaType: 'movie', tmdbId: i, addedAt: i },
      });
    }
    api.respondWith = (req) => allApplied(req);

    await pushPending({ store, api, deviceId: 'dev-1', now: nowFn, batchSize: 2 });
    expect(api.pushCalls[0]!.ops).toHaveLength(2);
    const rest = await readAll<OutboxOp>(store, 'outbox');
    expect(rest).toHaveLength(1);
    expect(rest[0]!.opId).toBe('op-3');

    const second = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn, batchSize: 2 });
    expect(second.applied).toEqual(['op-3']);
    expect(await readAll(store, 'outbox')).toHaveLength(0);
  });

  it('queueOrder is a persistent monotonic counter and recovery boundaries survive a restart', async () => {
    await store.enqueue({
      entity: 'watchlist',
      entityKey: '["p1","movie",1]',
      fields: { profileId: 'p1', mediaType: 'movie', tmdbId: 1, addedAt: 10 },
    });
    await store.enqueue({
      entity: 'watchlist',
      entityKey: '["p1","movie",2]',
      fields: { profileId: 'p1', mediaType: 'movie', tmdbId: 2, addedAt: 11 },
    });
    await store.recordRecoveryBoundary(); // boundary = 3 (queueCounter 2 + 1)
    store.close();

    // Simulated app restart: new store instance, same database.
    const restarted = new UserDataStore({ factory, now: nowFn, randomId });
    await restarted.init('acc1');
    const state = await restarted.getSyncState();
    expect(state.queueCounter).toBe(2);
    expect(state.recoveryBoundaries).toEqual([3]);

    const ops = await restarted.pendingOps(10);
    expect(ops.map((o) => o.queueOrder).sort((a, b) => a - b)).toEqual([1, 2]);
    restarted.close();
  });

  // ---- progress/history ops require profileDataEpoch (CodeRabbit Major, PR #41) ----
  //
  // The server stores progress/history in an epoch-scoped table and rejects
  // an op without `profileDataEpoch` (PROFILE_DATA_EPOCH_REQUIRED); a plain
  // rejection DROPS the op, so epoch-less ops must never reach the wire.
  // They are held in the outbox and stamped once the profile's epoch is
  // locally known (sync delivery or the profile-confirmation flow).

  it('progress/history ops without profileDataEpoch are held until the profile epoch is known', async () => {
    // Profile row exists, but its dataEpoch has not arrived yet.
    await putRow(store, 'profiles', {
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      createdAt: 1,
    });
    await store.enqueue({
      entity: 'progress',
      entityKey: '["p1","movie",1,0,0]',
      fields: {
        profileId: 'p1',
        mediaType: 'movie',
        tmdbId: 1,
        season: 0,
        episode: 0,
        positionMs: 1,
        durationMs: 10,
        completed: false,
        updatedAt: 1,
      },
    });
    await store.enqueue({
      entity: 'history',
      entityKey: 'evt-1',
      fields: {
        eventId: 'evt-1',
        profileId: 'p1',
        mediaType: 'movie',
        tmdbId: 1,
        season: 0,
        episode: 0,
        positionMs: 1,
        durationMs: 10,
        completed: false,
        startedAt: 1,
        deviceId: 'dev-1',
      },
    });

    // Nothing is sent: the ops stay queued instead of being rejected+dropped.
    const held = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });
    expect(held.pushed).toBe(0);
    expect(api.pushCalls).toHaveLength(0);
    expect(await readAll(store, 'outbox')).toHaveLength(2);

    // The profile epoch arrives -> the next push stamps both ops and sends
    // them with the epoch (the stamp is durable, not just in memory).
    await putRow(store, 'profiles', {
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      createdAt: 1,
      dataEpoch: 'epoch-1',
    });
    api.respondWith = (req) => allApplied(req, 1);
    const pushed = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });
    expect(pushed.pushed).toBe(2);
    for (const wire of api.pushCalls[0]!.ops) {
      expect(wire.profileDataEpoch).toBe('epoch-1');
    }
    expect(pushed.applied).toEqual(['op-1', 'op-2']);
    expect(await readAll(store, 'outbox')).toHaveLength(0);
  });

  it('a queued op keeps its confirmed profileDataEpoch: never re-stamped from a newer profile epoch', async () => {
    await putRow(store, 'profiles', {
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      createdAt: 1,
      dataEpoch: 'epoch-2',
    });
    await store.enqueue({
      entity: 'progress',
      entityKey: '["p1","movie",1,0,0]',
      fields: {
        profileId: 'p1',
        mediaType: 'movie',
        tmdbId: 1,
        season: 0,
        episode: 0,
        positionMs: 1,
        durationMs: 10,
        completed: false,
        updatedAt: 1,
      },
      profileDataEpoch: 'epoch-1', // confirmed with the op at write time
    });
    api.respondWith = (req) => allApplied(req, 1);

    const outcome = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });

    expect(outcome.applied).toEqual(['op-1']);
    expect(api.pushCalls[0]!.ops[0]!.profileDataEpoch).toBe('epoch-1');
  });

  it('ops of a deleted profile stay queued: no epoch is served for a tombstoned profile', async () => {
    await putRow(store, 'profiles', {
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      createdAt: 1,
      dataEpoch: 'epoch-1',
      deleted: true,
    });
    await store.enqueue({
      entity: 'progress',
      entityKey: '["p1","movie",1,0,0]',
      fields: {
        profileId: 'p1',
        mediaType: 'movie',
        tmdbId: 1,
        season: 0,
        episode: 0,
        positionMs: 1,
        durationMs: 10,
        completed: false,
        updatedAt: 1,
      },
    });

    const outcome = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });

    expect(outcome.pushed).toBe(0);
    expect(api.pushCalls).toHaveLength(0);
    expect(await readAll(store, 'outbox')).toHaveLength(1);
  });

  // ---- rule-16 stamp guard: observed deletions block auto-stamping (CodeRabbit Major, PR #41) ----
  //
  // A profile whose deletion (tombstone) or wipe marker (progressHistoryWiped)
  // the device observed must never be auto-stamped with its restored epoch:
  // that would bypass the STALE_EPOCH protection and silently re-push data
  // that predates the deletion. Its epoch-less ops stay held for the explicit
  // keep/discard choice; an explicitly saved op (userSaved) is the user's own
  // decision and is stamped normally.

  const PROGRESS_FIELDS = {
    profileId: 'p1',
    mediaType: 'movie',
    tmdbId: 1,
    season: 0,
    episode: 0,
    positionMs: 1,
    durationMs: 10,
    completed: false,
    updatedAt: 1,
  };

  it('epoch-less ops of an observed-deleted profile stay held even when the restored epoch is known', async () => {
    // Deleted + restored elsewhere; this device observed the tombstone and
    // now holds the live restored row with a NEW epoch.
    await store.markProfileRecoveryObserved('p1');
    await putRow(store, 'profiles', {
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      createdAt: 1,
      dataEpoch: 'epoch-2',
    });
    await store.enqueue({
      entity: 'progress',
      entityKey: '["p1","movie",1,0,0]',
      fields: PROGRESS_FIELDS,
    });

    const outcome = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });

    expect(outcome.pushed).toBe(0);
    expect(api.pushCalls).toHaveLength(0);
    const ops = await readAll<OutboxOp>(store, 'outbox');
    expect(ops).toHaveLength(1);
    expect(ops[0]?.profileDataEpoch).toBeUndefined(); // never rebased to epoch-2
  });

  it('an explicitly saved (userSaved) op of an observed profile is stamped and pushed', async () => {
    await store.markProfileRecoveryObserved('p1');
    await putRow(store, 'profiles', {
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      createdAt: 1,
      dataEpoch: 'epoch-2',
    });
    await store.enqueue({
      entity: 'progress',
      entityKey: '["p1","movie",1,0,0]',
      fields: PROGRESS_FIELDS,
      userSaved: true, // explicit keep/discard resolution happened
      userSavedEpoch: 'epoch-2', // approval bound to the observed generation
    });
    api.respondWith = (req) => allApplied(req, 1);

    const outcome = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });

    expect(outcome.applied).toEqual(['op-1']);
    expect(api.pushCalls[0]!.ops[0]!.profileDataEpoch).toBe('epoch-2');
  });

  it('a kept op is BOUND to the approval-time epoch: a newer generation re-holds it', async () => {
    // CodeRabbit Major, PR #41 round 13: the keep decision binds to the
    // generation observed at approval (userSavedEpoch). When a later deletion
    // + revival changes the epoch BEFORE the op is pushed, stamping the newer
    // epoch would bypass the observed-deletion check - the op must be held
    // again for a new explicit decision instead. The approval ALSO stamps the
    // op with the approved epoch (round 14: «сохранить» stamps E), and the
    // re-hold guard catches the generation change on both epoch-less and
    // stamped kept ops.
    await putRow(store, 'profiles', {
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      createdAt: 1,
      dataEpoch: 'epoch-1',
    });
    await store.markProfileRecoveryObserved('p1'); // deletion observed -> stamp blocked
    await store.enqueue({
      entity: 'progress',
      entityKey: '["p1","movie",1,0,0]',
      fields: PROGRESS_FIELDS,
    });
    await store.resolveHeldOp('op-1', 'keep'); // approval at generation epoch-1
    const afterKeep = (await readAll<OutboxOp>(store, 'outbox'))[0]!;
    expect(afterKeep.userSavedEpoch).toBe('epoch-1');
    expect(afterKeep.profileDataEpoch).toBe('epoch-1'); // approval stamps the epoch

    // A revival with a NEWER generation arrives before the push.
    await putRow(store, 'profiles', {
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      createdAt: 1,
      dataEpoch: 'epoch-2',
    });
    api.respondWith = (req) => allApplied(req, 1);

    const outcome = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });

    expect(outcome.pushed).toBe(0);
    expect(api.pushCalls).toHaveLength(0); // never stamped with epoch-2
    const op = (await readAll<OutboxOp>(store, 'outbox'))[0]!;
    expect(op.profileDataEpoch).toBe('epoch-1'); // keeps the approved epoch, never rebased
    expect(op.hold).toBe('staleEpoch'); // held again for a new decision
    expect(outcome.held).toEqual([{ opId: 'op-1', hold: 'staleEpoch' }]);

    // The user keeps again: the decision re-binds to epoch-2 and pushes.
    await store.resolveHeldOp('op-1', 'keep');
    expect((await readAll<OutboxOp>(store, 'outbox'))[0]?.userSavedEpoch).toBe('epoch-2');
    const outcome2 = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });
    expect(outcome2.applied).toEqual(['op-1']);
    expect(api.pushCalls[0]!.ops[0]!.profileDataEpoch).toBe('epoch-2');
  });

  it('keep with no known profile epoch stays held: the approval does not survive a later generation change', async () => {
    // CodeRabbit Major, PR #41 round 14: a keep approval cannot be bound to a
    // generation the user never saw - the op stays held until the epoch is
    // observed and the user decides again.
    await store.markProfileRecoveryObserved('p1'); // deletion observed
    await store.enqueue({
      entity: 'progress',
      entityKey: '["p1","movie",1,0,0]',
      fields: PROGRESS_FIELDS,
    });
    // No profile row: the generation is unknown.
    const unknown = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });
    expect(unknown.pushed).toBe(0);
    await store.resolveHeldOp('op-1', 'keep'); // approval without a known epoch
    const op = (await readAll<OutboxOp>(store, 'outbox'))[0]!;
    expect(op.userSaved).toBeUndefined(); // the approval did NOT take effect
    expect(op.userSavedEpoch).toBeUndefined();

    // The generation arrives later (revival) - the stale approval must not
    // stamp the op with it (deletion was observed -> stamp blocked).
    await putRow(store, 'profiles', {
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      createdAt: 1,
      dataEpoch: 'epoch-2',
    });
    api.respondWith = (req) => allApplied(req, 1);
    const after = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });
    expect(after.pushed).toBe(0);
    expect(api.pushCalls).toHaveLength(0);
    expect((await readAll<OutboxOp>(store, 'outbox'))[0]?.profileDataEpoch).toBeUndefined();

    // The user decides again WITH the generation known: bound, stamped, pushed.
    await store.resolveHeldOp('op-1', 'keep');
    const kept = (await readAll<OutboxOp>(store, 'outbox'))[0]!;
    expect(kept.userSavedEpoch).toBe('epoch-2');
    expect(kept.profileDataEpoch).toBe('epoch-2');
    const done = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });
    expect(done.applied).toEqual(['op-1']);
    expect(api.pushCalls[0]!.ops[0]!.profileDataEpoch).toBe('epoch-2');
  });

  it('explicit keep stamps the restored epoch onto ops that already carry one (progress AND history)', async () => {
    // CodeRabbit Major, PR #41 round 14: a kept op carrying E1 must be
    // stamped with the restored epoch E2 at approval - otherwise the next
    // push sends E1 again (awaitingProfileEpoch only accepts epoch-less ops).
    await putRow(store, 'profiles', {
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      createdAt: 1,
      dataEpoch: 'epoch-1',
    });
    await store.enqueue({
      entity: 'progress',
      entityKey: '["p1","movie",1,0,0]',
      fields: PROGRESS_FIELDS,
      profileDataEpoch: 'epoch-1',
    });
    await store.enqueue({
      entity: 'history',
      entityKey: 'evt-1',
      fields: {
        eventId: 'evt-1',
        profileId: 'p1',
        mediaType: 'movie',
        tmdbId: 1,
        season: 0,
        episode: 0,
        positionMs: 1,
        durationMs: 10,
        completed: false,
        startedAt: 1,
        deviceId: 'dev-1',
      },
      profileDataEpoch: 'epoch-1',
    });
    api.respondWith = (req) => ({
      results: req.ops.map((op) => ({
        opId: op.opId,
        status: 'rejected' as const,
        code: 'PROFILE_DATA_STALE_EPOCH',
      })),
      cursor: 0,
    });
    const held = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });
    expect(held.held).toHaveLength(2);

    // The restored generation arrives.
    await putRow(store, 'profiles', {
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      createdAt: 1,
      dataEpoch: 'epoch-2',
    });
    await store.resolveHeldOp('op-1', 'keep');
    await store.resolveHeldOp('op-2', 'keep');
    for (const op of await readAll<OutboxOp>(store, 'outbox')) {
      expect(op.userSavedEpoch).toBe('epoch-2');
      expect(op.profileDataEpoch).toBe('epoch-2'); // stamped at approval
      expect(op.hold).toBeUndefined();
    }
    api.respondWith = (req) => allApplied(req, 2);
    const done = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });
    expect(done.applied).toEqual(['op-1', 'op-2']);
    for (const wire of api.pushCalls[1]!.ops) {
      expect(wire.profileDataEpoch).toBe('epoch-2');
    }
  });

  it('a generation-check re-hold is reported even when nothing is pushable', async () => {
    // CodeRabbit Minor, PR #41 round 14: the re-hold persisted during stamping
    // must appear in PushOutcome.held on EVERY path - including an empty batch.
    await putRow(store, 'profiles', {
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      createdAt: 1,
      dataEpoch: 'epoch-1',
    });
    await store.enqueue({
      entity: 'progress',
      entityKey: '["p1","movie",1,0,0]',
      fields: PROGRESS_FIELDS,
    });
    await store.resolveHeldOp('op-1', 'keep'); // bound + stamped epoch-1
    await putRow(store, 'profiles', {
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      createdAt: 1,
      dataEpoch: 'epoch-2',
    });
    api.respondWith = (req) => allApplied(req, 1);

    const outcome = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });

    expect(outcome.pushed).toBe(0);
    expect(api.pushCalls).toHaveLength(0);
    expect(outcome.held).toEqual([{ opId: 'op-1', hold: 'staleEpoch' }]);
  });

  it('a generation-check re-hold survives a network-failure outcome', async () => {
    // CodeRabbit Minor, PR #41 round 14: newly created stamping holds are
    // preserved across every outcome path, including a network failure.
    await putRow(store, 'profiles', {
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      createdAt: 1,
      dataEpoch: 'epoch-1',
    });
    await store.enqueue({
      entity: 'progress',
      entityKey: '["p1","movie",1,0,0]',
      fields: PROGRESS_FIELDS,
    });
    await store.resolveHeldOp('op-1', 'keep'); // bound + stamped epoch-1
    await store.enqueue({
      entity: 'watchlist',
      entityKey: '["p1","movie",7]',
      fields: { profileId: 'p1', mediaType: 'movie', tmdbId: 7, addedAt: 5 },
    });
    await putRow(store, 'profiles', {
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      createdAt: 1,
      dataEpoch: 'epoch-2',
    });
    api.failWith = new Error('network down');

    const outcome = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });

    expect(outcome.networkError).toBe(true);
    expect(outcome.pushed).toBe(1); // the watchlist op went on the wire
    expect(outcome.held).toEqual([{ opId: 'op-1', hold: 'staleEpoch' }]);
  });

  it('keep restores the wiped activity row at the approved epoch (progress AND history)', async () => {
    // CodeRabbit follow-up, PR #41 round 14: the wipe marker can remove the
    // local activity row before the user chooses keep - the keep path must
    // restore it at the approved epoch (spec rule 16 «сохранить»).
    await putRow(store, 'profiles', {
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      createdAt: 1,
      dataEpoch: 'epoch-2',
    });
    await store.enqueue({
      entity: 'progress',
      entityKey: '["p1","movie",1,0,0]',
      fields: PROGRESS_FIELDS,
    });
    await store.enqueue({
      entity: 'history',
      entityKey: 'evt-1',
      fields: {
        eventId: 'evt-1',
        profileId: 'p1',
        mediaType: 'movie',
        tmdbId: 1,
        season: 0,
        episode: 0,
        positionMs: 1,
        durationMs: 10,
        completed: false,
        startedAt: 1,
        deviceId: 'dev-1',
      },
    });
    await store.resolveHeldOp('op-1', 'keep');
    await store.resolveHeldOp('op-2', 'keep');

    const progressRows = await readAll<Progress>(store, 'progress');
    expect(progressRows).toHaveLength(1);
    expect(progressRows[0]!.dataEpoch).toBe('epoch-2');
    expect(progressRows[0]!.positionMs).toBe(PROGRESS_FIELDS.positionMs);
    const historyRows = await readAll(store, 'history');
    expect(historyRows).toHaveLength(1);
    expect((historyRows[0] as Record<string, unknown>)['dataEpoch']).toBe('epoch-2');
  });

  it('keep preserves a NEWER server-version activity row untouched', async () => {
    // CodeRabbit follow-up, PR #41 round 14: a newer server version must
    // never be overwritten by the kept offline value.
    await putRow(store, 'profiles', {
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      createdAt: 1,
      dataEpoch: 'epoch-1',
    });
    await store.enqueue({
      entity: 'progress',
      entityKey: '["p1","movie",1,0,0]',
      fields: PROGRESS_FIELDS,
    });
    await putRow(store, 'progress', {
      ...PROGRESS_FIELDS,
      positionMs: 99,
      dataEpoch: 'epoch-5',
    });
    await store.resolveHeldOp('op-1', 'keep');

    const rows = await readAll<Progress>(store, 'progress');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.positionMs).toBe(99); // newer server version preserved
    expect(rows[0]!.dataEpoch).toBe('epoch-5');
  });

  it('keep stamps an OLDER activity row at the approved epoch, preserving content', async () => {
    // Spec rule 16 «сохранить»: the kept record is stamped with the restored
    // epoch E so the cleanup for E preserves it - content stays the user's.
    // Decimal epochs compare numerically (like the wipe flow); an opaque
    // row epoch is never re-stamped on a guess (same rule as isStaleRowEpoch).
    await putRow(store, 'profiles', {
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      createdAt: 1,
      dataEpoch: '2',
    });
    await store.enqueue({
      entity: 'progress',
      entityKey: '["p1","movie",1,0,0]',
      fields: PROGRESS_FIELDS,
    });
    await putRow(store, 'progress', {
      ...PROGRESS_FIELDS,
      positionMs: 5,
      dataEpoch: '1',
    });
    await store.resolveHeldOp('op-1', 'keep');

    const rows = await readAll<Progress>(store, 'progress');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.positionMs).toBe(5); // content preserved
    expect(rows[0]!.dataEpoch).toBe('2'); // stamped at the approved epoch
  });

  it('holdOpForNewDecision writes the hold only while the snapshot approval is current', async () => {
    // CodeRabbit Minor, PR #41 round 15: engine coalescing does not serialize
    // resolveHeldOp with push - a keep approval completed AFTER the push
    // snapshot must not be overwritten by the stale generation check.
    await putRow(store, 'profiles', {
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      createdAt: 1,
      dataEpoch: 'epoch-1',
    });
    await store.enqueue({
      entity: 'progress',
      entityKey: '["p1","movie",1,0,0]',
      fields: PROGRESS_FIELDS,
    });
    await store.resolveHeldOp('op-1', 'keep'); // approval bound to epoch-1

    // Unchanged approval -> the hold is written once.
    expect(await store.holdOpForNewDecision('op-1', 'staleEpoch', 'epoch-1')).toBe(true);
    expect((await readAll<OutboxOp>(store, 'outbox'))[0]!.hold).toBe('staleEpoch');
    // Already held -> no duplicate write/report.
    expect(await store.holdOpForNewDecision('op-1', 'staleEpoch', 'epoch-1')).toBe(false);

    // The approval moves to epoch-2 AFTER the snapshot (the race): the stale
    // epoch-1 snapshot must NOT overwrite the completed epoch-2 approval.
    await putRow(store, 'profiles', {
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      createdAt: 1,
      dataEpoch: 'epoch-2',
    });
    await store.resolveHeldOp('op-1', 'keep'); // re-approves at epoch-2, hold released
    expect(await store.holdOpForNewDecision('op-1', 'staleEpoch', 'epoch-1')).toBe(false);
    const op = (await readAll<OutboxOp>(store, 'outbox'))[0]!;
    expect(op.hold).toBeUndefined(); // the completed approval stands
    expect(op.userSavedEpoch).toBe('epoch-2');

    // A missing op is never held.
    expect(await store.holdOpForNewDecision('nope', 'staleEpoch', 'epoch-2')).toBe(false);
  });

  it('a restored profile row that still carries the wipe marker blocks auto-stamping', async () => {
    // No observation marker (e.g. a database written before the marker
    // existed): the live row's progressHistoryWiped flag blocks the stamp.
    await putRow(store, 'profiles', {
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      createdAt: 1,
      dataEpoch: 'epoch-2',
      progressHistoryWiped: true,
    });
    await store.enqueue({
      entity: 'progress',
      entityKey: '["p1","movie",1,0,0]',
      fields: PROGRESS_FIELDS,
    });

    const outcome = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });

    expect(outcome.pushed).toBe(0);
    expect(api.pushCalls).toHaveLength(0);
    expect(await readAll(store, 'outbox')).toHaveLength(1);
  });

  it('empty outbox -> no push call', async () => {
    const outcome = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });
    expect(outcome.pushed).toBe(0);
    expect(api.pushCalls).toHaveLength(0);
  });
});

describe('push queue DEVICE_UNKNOWN hold (ADR-030 D5.2/F4, phase 1 Task 4)', () => {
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

  async function enqueueProgress(): Promise<void> {
    await store.enqueue({
      entity: 'progress',
      entityKey: '["p1","movie",1,0,0]',
      fields: {
        profileId: 'p1',
        mediaType: 'movie',
        tmdbId: 1,
        season: 0,
        episode: 0,
        positionMs: 1,
        durationMs: 10,
        completed: false,
        updatedAt: 1,
      },
      profileDataEpoch: 'epoch-1',
    });
  }

  const rejectUnknownDevice = (req: PushRequest): PushResponse => ({
    results: req.ops.map((op) => ({
      opId: op.opId,
      status: 'rejected' as const,
      code: 'DEVICE_UNKNOWN',
    })),
    cursor: 0,
  });

  it('rejected DEVICE_UNKNOWN -> durable hold; op stays in the outbox; nothing logged as rejected', async () => {
    await enqueueProgress();
    api.respondWith = rejectUnknownDevice;

    const held = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });

    expect(held.held).toEqual([{ opId: 'op-1', hold: 'deviceUnknown' }]);
    const ops = await readAll<OutboxOp>(store, 'outbox');
    expect(ops).toHaveLength(1);
    expect(ops[0]!.hold).toBe('deviceUnknown');
    // F4 regression: a plain rejection would drop the op and log the reason.
    expect(await store.listRejectedLog()).toEqual([]);
  });

  it('held DEVICE_UNKNOWN op is not retried until released', async () => {
    await enqueueProgress();
    api.respondWith = rejectUnknownDevice;
    const held = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });
    expect(held.held).toEqual([{ opId: 'op-1', hold: 'deviceUnknown' }]);

    const skipped = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });
    expect(skipped.pushed).toBe(0);
    expect(api.pushCalls).toHaveLength(1);
  });

  it('releaseDeviceHold -> next push sends the op again', async () => {
    await enqueueProgress();
    let phase = 0;
    api.respondWith = (req) => {
      if (phase === 0) {
        return rejectUnknownDevice(req);
      }
      return allApplied(req, 2);
    };
    const held = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });
    expect(held.held).toEqual([{ opId: 'op-1', hold: 'deviceUnknown' }]);

    await store.releaseDeviceHold('op-1');
    phase = 1;
    const done = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });
    expect(done.applied).toEqual(['op-1']);
    expect(done.held).toEqual([]);
    expect(await readAll(store, 'outbox')).toHaveLength(0);
  });

  it('two-device sim: unregistered device holds its ops; registerDevice + release applies them', async () => {
    await store.enqueue({
      entity: 'profile',
      entityKey: 'p1',
      fields: {
        profileId: 'p1',
        kind: 'adult',
        name: 'P1',
        familyVisible: true,
        deleted: false,
        createdAt: 1,
      },
    });
    const sim = new SyncServerSim({ rejectUnknownDevice: true });

    const held = await pushPending({ store, api: sim, deviceId: DEVICE_B, now: nowFn });
    expect(held.held).toEqual([{ opId: 'op-1', hold: 'deviceUnknown' }]);
    expect(sim.totalRevisions()).toBe(0);

    await sim.registerDevice({ deviceId: DEVICE_B, name: 'Device B', platform: 'test' });
    await store.releaseDeviceHold('op-1');
    const done = await pushPending({ store, api: sim, deviceId: DEVICE_B, now: nowFn });
    expect(done.applied).toEqual(['op-1']);
    expect(sim.totalRevisions()).toBe(1);
  });

  it('DEVICE_UNKNOWN hold survives epoch recovery; the generation check runs only after release', async () => {
    // A kept op approved at epoch E1, then rejected DEVICE_UNKNOWN: the
    // registration gate is in place while the profile moves to E2.
    await putRow(store, 'profiles', {
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      dataEpoch: 'E1',
      createdAt: 1,
    });
    await enqueueProgress();
    await store.updateOutboxOp('op-1', {
      userSaved: true,
      userSavedEpoch: 'E1',
      profileDataEpoch: 'E1',
      hold: 'deviceUnknown',
      lastError: 'DEVICE_UNKNOWN',
    });
    // A pull installs the NEWER generation E2 (CodeRabbit Minor, PR #55).
    await putRow(store, 'profiles', {
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      dataEpoch: 'E2',
      createdAt: 1,
    });

    // Stamping must NOT replace the registration gate with a newer hold:
    // the device still needs registration (CodeRabbit Minor, PR #55).
    const duringHold = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });
    expect(duringHold.pushed).toBe(0);
    expect(duringHold.held).toEqual([]); // pre-existing holds are not re-reported
    const heldOp = (await readAll<OutboxOp>(store, 'outbox'))[0]!;
    expect(heldOp.hold).toBe('deviceUnknown');
    expect(heldOp.profileDataEpoch).toBe('E1'); // not re-stamped while held

    // Registration succeeds -> the hold releases -> the next round re-checks
    // the generation BEFORE sending: E2 differs from the approved E1, so the
    // op is held again for a new explicit decision (both requirements survive).
    await store.releaseDeviceHold('op-1');
    const afterRelease = await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });
    expect(afterRelease.held).toEqual([{ opId: 'op-1', hold: 'staleEpoch' }]);
    expect(afterRelease.pushed).toBe(0);
    expect(api.pushCalls).toHaveLength(0); // re-held before any wire request
    const reHeld = (await readAll<OutboxOp>(store, 'outbox'))[0]!;
    expect(reHeld.hold).toBe('staleEpoch');
  });
});

describe('push queue NAME_TAKEN reconciliation hold (ADR-030 D2.3/D6.2a, phase 1 Task 5)', () => {
  let factory: IDBFactory;
  let store: UserDataStore;
  let sim: SyncServerSim;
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
    sim = new SyncServerSim();
  });

  function push(): ReturnType<typeof pushPending> {
    return pushPending({ store, api: sim, deviceId: 'dev-1', now: nowFn });
  }

  async function seedServerProfile(profileId: string, name: string): Promise<void> {
    await store.enqueue({
      entity: 'profile',
      entityKey: profileId,
      fields: { profileId, kind: 'adult', name, familyVisible: true, deleted: false, createdAt: 1 },
    });
    const outcome = await push();
    expect(outcome.applied).toEqual([`op-${idCounter}`]);
  }

  async function enqueueDefaultOp(name: string): Promise<void> {
    await store.enqueue({
      entity: 'profile',
      entityKey: 'p1',
      fields: { profileId: 'p1', kind: 'adult', name, familyVisible: true, deleted: false, createdAt: 2 },
    });
  }

  it('default creation-op rejected PROFILE_NAME_TAKEN -> durable hold + pending reconciliation; never logged as rejected', async () => {
    // A live server profile already carries the name (case-insensitive).
    await seedServerProfile('p0', 'Shared');
    await store.setDefaultProfileId('p1');
    await enqueueDefaultOp('shared');

    const held = await push();

    expect(held.held).toEqual([{ opId: 'op-2', hold: 'reconciliation' }]);
    expect(held.rejected).toEqual([]);
    // F1/D6.2a: the op survives the offline edit - no silent drop.
    expect(await readAll(store, 'outbox')).toHaveLength(1);
    expect(await store.listRejectedLog()).toEqual([]);
    expect(await store.getPendingReconciliation()).toEqual({
      opId: 'op-2',
      localProfileId: 'p1',
      localName: 'shared',
      rejectedAt: 1000,
    });
  });

  it('NON-default profile op + PROFILE_NAME_TAKEN -> plain path unchanged (D2.4 regression)', async () => {
    await seedServerProfile('p0', 'Shared');
    // defaultProfileId is never set, so p1/p2 ops take the plain path.
    await store.enqueue({
      entity: 'profile',
      entityKey: 'p2',
      fields: { profileId: 'p2', kind: 'adult', name: 'Shared', familyVisible: true, deleted: false, createdAt: 2 },
    });

    const outcome = await push();

    expect(outcome.rejected).toEqual([{ opId: 'op-2', code: 'PROFILE_NAME_TAKEN' }]);
    expect(outcome.held).toEqual([]);
    expect(await store.listRejectedLog()).toEqual([
      { opId: 'op-2', entity: 'profile', entityKey: 'p2', code: 'PROFILE_NAME_TAKEN', at: 1000 },
    ]);
    expect(await readAll(store, 'outbox')).toHaveLength(0);
    expect(await store.getPendingReconciliation()).toBeUndefined();
  });

  it('repeat PROFILE_NAME_TAKEN while pending exists -> pending overwritten, hold kept', async () => {
    await seedServerProfile('p0', 'Shared');
    await store.setDefaultProfileId('p1');
    await enqueueDefaultOp('shared');

    const first = await push();
    expect(first.held).toEqual([{ opId: 'op-2', hold: 'reconciliation' }]);

    // Manual hold release (the resolve API lands in Tasks 6-7) + a later
    // rejection: the pending record is overwritten for the SAME op.
    await store.updateOutboxOp('op-2', { hold: undefined });
    now = 2000;
    const second = await push();

    expect(second.held).toEqual([{ opId: 'op-2', hold: 'reconciliation' }]);
    expect(await store.getPendingReconciliation()).toEqual({
      opId: 'op-2',
      localProfileId: 'p1',
      localName: 'shared',
      rejectedAt: 2000,
    });
    expect(await readAll(store, 'outbox')).toHaveLength(1);
    // The server never committed the colliding profile.
    expect(sim.revisionCount('profile', 'p1')).toBe(0);
  });

  it('CONFIRMED default profile rename collision -> plain rejection (no creation-only reconciliation)', async () => {
    // The local default profile is SERVER-CONFIRMED: its dataEpoch arrived.
    await putRow(store, 'profiles', {
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      dataEpoch: 'epoch-1',
      deleted: false,
      createdAt: 1,
    });
    // A live server profile already carries the target name (case-insensitive).
    await seedServerProfile('p0', 'Shared');
    await store.setDefaultProfileId('p1');
    // An offline RENAME of the confirmed default profile to a taken name.
    await enqueueDefaultOp('shared');

    const outcome = await push();

    // Greptile P1 / CodeRabbit Major (PR #55): the edit of a CONFIRMED
    // profile must NOT enter the creation-only reconciliation flow - a map
    // decision would delete a profile that still exists server-side. It keeps
    // the plain rejection path (D2.4): no hold, no pending, op dropped.
    expect(outcome.rejected).toEqual([{ opId: 'op-2', code: 'PROFILE_NAME_TAKEN' }]);
    expect(outcome.held).toEqual([]);
    expect(await store.getPendingReconciliation()).toBeUndefined();
    expect(await readAll(store, 'outbox')).toHaveLength(0);
    expect(await store.listRejectedLog()).toEqual([
      { opId: 'op-2', entity: 'profile', entityKey: 'p1', code: 'PROFILE_NAME_TAKEN', at: 1000 },
    ]);
  });

  it('sibling profile op APPLIED in the SAME batch -> plain rejection, no reconciliation hold (CodeRabbit Major k0h)', async () => {
    // A live server profile already carries the creation's name (case-insens.).
    await seedServerProfile('p0', 'Shared');
    await store.setDefaultProfileId('p1');
    // op-2: the DEFAULT profile creation - collides with p0 -> NAME_TAKEN.
    await enqueueDefaultOp('Shared');
    // op-3: an offline rename of the SAME UUID to a free name. The server has
    // no record under p1 yet, so it UPSERTS the rename (no collision) - the
    // applied sibling proves the UUID exists server-side.
    await store.enqueue({
      entity: 'profile',
      entityKey: 'p1',
      fields: { profileId: 'p1', kind: 'adult', name: 'Shared 2', familyVisible: true, deleted: false, createdAt: 2 },
    });

    const outcome = await push();

    // CodeRabbit Major (PR #55, k0h): a missing local epoch does NOT prove the
    // server has not created this UUID - the applied sibling does. The rejected
    // creation is then an EDIT of a confirmed profile, NOT a creation-only
    // collision: plain rejection path (D2.4), no hold, no pending. Without the
    // sibling exclusion the pending would route the user into a map that
    // deletes a profile live server-side.
    expect(outcome.rejected).toEqual([{ opId: 'op-2', code: 'PROFILE_NAME_TAKEN' }]);
    expect(outcome.held).toEqual([]);
    expect(outcome.applied).toEqual(['op-3']);
    expect(await store.getPendingReconciliation()).toBeUndefined();
    expect(await readAll(store, 'outbox')).toHaveLength(0);
    // The server holds the UUID: the applied sibling created it.
    expect(sim.revisionCount('profile', 'p1')).toBe(1);
    expect(await store.listRejectedLog()).toEqual([
      { opId: 'op-2', entity: 'profile', entityKey: 'p1', code: 'PROFILE_NAME_TAKEN', at: 1000 },
    ]);
  });

  it('op acked concurrently mid-request -> hold tx writes NOTHING (no stranded hold, no phantom pending)', async () => {
    await seedServerProfile('p0', 'Shared');
    await store.setDefaultProfileId('p1');
    await enqueueDefaultOp('shared');

    // A concurrent consumer acks the op WHILE the push request is in flight;
    // the response still reports NAME_TAKEN (the rejection crossed the ack).
    const racingApi: SyncApi = {
      async push(req) {
        await store.ackOps(req.ops.map((op) => op.opId));
        return {
          results: req.ops.map((op) => ({
            opId: op.opId,
            status: 'rejected' as const,
            code: 'PROFILE_NAME_TAKEN',
          })),
          cursor: 0,
        };
      },
      async pull() {
        throw new Error('pull is not used here');
      },
      async bootstrap() {
        throw new Error('bootstrap is not used here');
      },
    };

    const outcome = await pushPending({ store, api: racingApi, deviceId: 'dev-1', now: nowFn });

    // Greptile P1 / CodeRabbit Major (PR #55): the hold transaction re-checks
    // the op; it is gone, so NEITHER the hold NOR the pending record is
    // written. No stranded held op, no phantom pending for a removed op.
    expect(outcome.held).toEqual([]);
    expect(await store.getPendingReconciliation()).toBeUndefined();
    const ops = await readAll<OutboxOp>(store, 'outbox');
    expect(ops).toHaveLength(0);
  });
});

describe('push queue awaitingEpoch status channel (ADR-030 D6.2b, phase 1 Task 8)', () => {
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

  function push(): ReturnType<typeof pushPending> {
    return pushPending({ store, api, deviceId: 'dev-1', now: nowFn });
  }

  async function seedEpochlessProgress(): Promise<void> {
    // The profile row exists, but its dataEpoch has not arrived yet.
    await putRow(store, 'profiles', {
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      createdAt: 1,
    });
    await store.enqueue({
      entity: 'progress',
      entityKey: '["p1","movie",1,0,0]',
      fields: {
        profileId: 'p1',
        mediaType: 'movie',
        tmdbId: 1,
        season: 0,
        episode: 0,
        positionMs: 1,
        durationMs: 10,
        completed: false,
        updatedAt: 1,
      },
    });
  }

  it('epoch-less progress op -> opId in awaitingEpoch; op NOT sent; no hold', async () => {
    await seedEpochlessProgress();

    const outcome = await push();

    expect(outcome.awaitingEpoch).toEqual(['op-1']);
    expect(outcome.pushed).toBe(0);
    expect(outcome.held).toEqual([]);
    expect(api.pushCalls).toHaveLength(0);
    expect(await readAll(store, 'outbox')).toHaveLength(1);
  });

  it('epoch appears -> op is stamped, sent, and NO LONGER in awaitingEpoch', async () => {
    await seedEpochlessProgress();
    expect((await push()).awaitingEpoch).toEqual(['op-1']);

    // Sync delivers the profile with its dataEpoch.
    await putRow(store, 'profiles', {
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      dataEpoch: 'epoch-1',
      createdAt: 1,
    });
    api.respondWith = (req) => allApplied(req, 5);

    const outcome = await push();

    expect(outcome.awaitingEpoch).toEqual([]);
    expect(outcome.applied).toEqual(['op-1']);
    expect(api.pushCalls).toHaveLength(1);
    expect(api.pushCalls[0]!.ops[0]!.profileDataEpoch).toBe('epoch-1');
  });

  it('held op (consent) is NOT duplicated into awaitingEpoch (its channel is held)', async () => {
    await seedEpochlessProgress();
    await store.updateOutboxOp('op-1', { hold: 'consent' });

    const outcome = await push();

    expect(outcome.awaitingEpoch).toEqual([]);
    expect(outcome.held).toEqual([]); // pre-existing holds are not re-reported
    expect(api.pushCalls).toHaveLength(0);
  });

  it('profile epoch KNOWN but stamp blocked -> recoveryBlocked channel, NOT awaitingEpoch', async () => {
    // The profile row EXISTS with a dataEpoch (the epoch HAS arrived), but
    // this device observed its wipe marker, so auto-stamping is blocked
    // (rule 16). The op carries no epoch and no hold.
    await putRow(store, 'profiles', {
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      dataEpoch: 'epoch-1',
      progressHistoryWiped: true, // -> isEpochStampBlocked
      createdAt: 1,
    });
    await store.enqueue({
      entity: 'progress',
      entityKey: '["p1","movie",1,0,0]',
      fields: {
        profileId: 'p1',
        mediaType: 'movie',
        tmdbId: 1,
        season: 0,
        episode: 0,
        positionMs: 1,
        durationMs: 10,
        completed: false,
        updatedAt: 1,
      },
    });

    const outcome = await push();

    // CodeRabbit Minor (PR #55): the op needs an explicit recovery DECISION,
    // not a wait for an epoch that never arrives - reported separately from
    // awaitingEpoch (truly unknown epochs) and held (durable holds).
    expect(outcome.awaitingEpoch).toEqual([]);
    expect(outcome.recoveryBlocked).toEqual(['op-1']);
    expect(outcome.pushed).toBe(0);
    expect(outcome.held).toEqual([]);
    expect(api.pushCalls).toHaveLength(0);
    expect(await readAll(store, 'outbox')).toHaveLength(1); // op stays queued
  });

  it('unknown epoch and recovery-blocked op are reported on SEPARATE channels', async () => {
    await seedEpochlessProgress(); // op-1: profile p1 WITHOUT an epoch
    // op-2: a DIFFERENT profile whose epoch IS known but blocked.
    await putRow(store, 'profiles', {
      profileId: 'p2',
      kind: 'adult',
      name: 'P2',
      familyVisible: true,
      dataEpoch: 'epoch-2',
      progressHistoryWiped: true,
      createdAt: 1,
    });
    await store.enqueue({
      entity: 'progress',
      entityKey: '["p2","movie",2,0,0]',
      fields: {
        profileId: 'p2',
        mediaType: 'movie',
        tmdbId: 2,
        season: 0,
        episode: 0,
        positionMs: 1,
        durationMs: 10,
        completed: false,
        updatedAt: 1,
      },
    });

    const outcome = await push();

    expect(outcome.awaitingEpoch).toEqual(['op-1']);
    expect(outcome.recoveryBlocked).toEqual(['op-2']);
  });

  it('recoveryBlocked is reported on EVERY outcome path (network failure)', async () => {
    // op-1: recovery-blocked (epoch known, wipe observed).
    await putRow(store, 'profiles', {
      profileId: 'p2',
      kind: 'adult',
      name: 'P2',
      familyVisible: true,
      dataEpoch: 'epoch-2',
      progressHistoryWiped: true,
      createdAt: 1,
    });
    await store.enqueue({
      entity: 'progress',
      entityKey: '["p2","movie",2,0,0]',
      fields: {
        profileId: 'p2',
        mediaType: 'movie',
        tmdbId: 2,
        season: 0,
        episode: 0,
        positionMs: 1,
        durationMs: 10,
        completed: false,
        updatedAt: 1,
      },
    });
    // op-2: pushable (epoch known, no block) - the batch is NOT empty.
    await putRow(store, 'profiles', {
      profileId: 'p3',
      kind: 'adult',
      name: 'P3',
      familyVisible: true,
      dataEpoch: 'epoch-3',
      createdAt: 1,
    });
    await store.enqueue({
      entity: 'progress',
      entityKey: '["p3","movie",3,0,0]',
      fields: {
        profileId: 'p3',
        mediaType: 'movie',
        tmdbId: 3,
        season: 0,
        episode: 0,
        positionMs: 1,
        durationMs: 10,
        completed: false,
        updatedAt: 1,
      },
    });
    api.failWith = new Error('offline');

    const outcome = await push();

    expect(outcome.networkError).toBe(true);
    expect(outcome.recoveryBlocked).toEqual(['op-1']);
    expect(outcome.awaitingEpoch).toEqual([]);
    expect(api.pushCalls).toHaveLength(1); // op-2 was sent before the failure
  });

  // ---------- CodeRabbit Major (PR #55, k0c): profile-dependent gate ----------

  async function seedEpochlessWatchlistOp(): Promise<void> {
    // The profile row exists, but its dataEpoch has not arrived yet.
    await putRow(store, 'profiles', {
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      createdAt: 1,
    });
    await store.enqueue({
      entity: 'watchlist',
      entityKey: '["p1","movie",1]',
      fields: { profileId: 'p1', mediaType: 'movie', tmdbId: 1, addedAt: 1 },
    });
  }

  it('watchlist op under an epoch-less profile -> gated: awaitingEpoch, NOT sent, op untouched', async () => {
    // A rejected default-profile creation is answered PER-OP: a watchlist op
    // sent in the same batch would be committed server-side under the local
    // UUID and acked locally - the reconciliation (map) could then never
    // re-key it. The gate keeps it OUT of the wire until the epoch arrives.
    await seedEpochlessWatchlistOp();

    const outcome = await push();

    expect(outcome.awaitingEpoch).toEqual(['op-1']);
    expect(outcome.pushed).toBe(0);
    expect(outcome.held).toEqual([]);
    expect(outcome.recoveryBlocked).toEqual([]);
    expect(api.pushCalls).toHaveLength(0);
    // The op stays in the outbox UNTOUCHED: no hold, no attempt bump.
    const ops = await readAll<OutboxOp>(store, 'outbox');
    expect(ops).toHaveLength(1);
    expect(ops[0]!.hold).toBeUndefined();
    expect(ops[0]!.attempts).toBeUndefined();
    expect(ops[0]!.nextAttemptAt).toBeUndefined();
  });

  it('profile epoch confirmed -> the gated watchlist op goes on the wire', async () => {
    await seedEpochlessWatchlistOp();
    expect((await push()).awaitingEpoch).toEqual(['op-1']);

    // Sync delivers the profile with its dataEpoch: the gate releases.
    await putRow(store, 'profiles', {
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      dataEpoch: 'epoch-1',
      createdAt: 1,
    });
    api.respondWith = (req) => allApplied(req, 5);

    const outcome = await push();

    expect(outcome.awaitingEpoch).toEqual([]);
    expect(outcome.applied).toEqual(['op-1']);
    expect(api.pushCalls).toHaveLength(1);
    expect(api.pushCalls[0]!.ops[0]!.entity).toBe('watchlist');
  });

  it('tombstoned profile -> dependent ops still go on the wire (deletion flow)', async () => {
    // deleteProfile tombstones the row AND queues deletion ops for its data;
    // those ops MUST reach the server - the gate never holds a tombstoned
    // profile's ops.
    await putRow(store, 'profiles', {
      profileId: 'p1',
      kind: 'adult',
      name: 'P1',
      familyVisible: true,
      deleted: true,
      createdAt: 1,
    });
    await store.enqueue({
      entity: 'watchlist',
      entityKey: '["p1","movie",1]',
      fields: { profileId: 'p1', mediaType: 'movie', tmdbId: 1, addedAt: 1 },
      deleted: true,
    });
    api.respondWith = (req) => allApplied(req, 5);

    const outcome = await push();

    expect(outcome.awaitingEpoch).toEqual([]);
    expect(outcome.applied).toEqual(['op-1']);
    expect(api.pushCalls).toHaveLength(1);
  });

  it('MISSING profile row -> dependent op is NOT gated (legacy/orphan ops still sync)', async () => {
    // Ops under an unknown profileId can NEVER be re-keyed by reconciliation
    // (the local default profile row always exists while its creation op is
    // unacked), so holding them would strand them forever - deviceSync-style
    // ops without a local profile row keep the old behavior.
    await store.enqueue({
      entity: 'watchlist',
      entityKey: '["p-x","movie",1]',
      fields: { profileId: 'p-x', mediaType: 'movie', tmdbId: 1, addedAt: 1 },
    });
    api.respondWith = (req) => allApplied(req, 5);

    const outcome = await push();

    expect(outcome.awaitingEpoch).toEqual([]);
    expect(outcome.applied).toEqual(['op-1']);
    expect(api.pushCalls).toHaveLength(1);
  });
});

describe('X-Client-Version transport contract (ADR-030 phase 3)', () => {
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
    api.respondWith = (req) => allApplied(req, 1);
  });

  async function enqueueProgress(): Promise<void> {
    await store.enqueue({
      entity: 'progress',
      entityKey: '["p1","movie",1,0,0]',
      fields: {
        profileId: 'p1',
        mediaType: 'movie',
        tmdbId: 1,
        season: 0,
        episode: 0,
        positionMs: 1,
        durationMs: 10,
        completed: false,
        updatedAt: 1,
      },
      profileDataEpoch: 'epoch-1',
    });
  }

  it('pushPending forwards clientVersion to api.push as transport options', async () => {
    await enqueueProgress();

    await pushPending({ store, api, deviceId: 'dev-1', now: nowFn, clientVersion: '1.2.3' });

    expect(api.pushOptsCalls.at(-1)).toEqual({ clientVersion: '1.2.3' });
  });

  it('legacy shape: no clientVersion -> api.push receives NO transport options', async () => {
    await enqueueProgress();

    await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });

    expect(api.pushOptsCalls.at(-1)).toBeUndefined();
  });

  it('pins the wire format: bare three-part semver passes through unchanged', async () => {
    await enqueueProgress();

    await pushPending({ store, api, deviceId: 'dev-1', now: nowFn, clientVersion: '10.20.30' });

    expect(api.pushOptsCalls.at(-1)?.clientVersion).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

describe('watchlist edit while push is in flight', () => {
  it('keeps the sent op unchanged and pushes the later edit after rebasing', async () => {
    const factory = new IDBFactory();
    let idCounter = 0;
    const store = new UserDataStore({
      factory,
      now: () => 10_000,
      randomId: () => `op-${(idCounter += 1)}`,
    });
    await store.init('acc1');
    await putRow(store, 'watchlist', {
      profileId: 'p1', mediaType: 'movie', tmdbId: 50,
      addedAt: 1000, status: 'added', updatedAt: 1000, seq: 40,
    });
    const api = createFakeApi();
    api.respondWith = (req) => allApplied(req, 41);
    api.onPushCall = async () => {
      await store.putWatchlist(
        { profileId: 'p1', mediaType: 'movie', tmdbId: 50, status: 'watched', updatedAt: 3000 },
        { opId: 'op-edit-2' },
      );
    };

    await store.putWatchlist(
      { profileId: 'p1', mediaType: 'movie', tmdbId: 50, status: 'watching', updatedAt: 2000 },
      { opId: 'op-edit-1' },
    );
    const first = await pushPending({ store, api, deviceId: 'dev-1' });

    expect(first.applied).toEqual(['op-edit-1']);
    expect(api.pushCalls[0]!.ops[0]!.fields['status']).toBe('watching');
    let ops = await readAll<OutboxOp>(store, 'outbox');
    expect(ops).toHaveLength(1);
    expect(ops[0]!.opId).toBe('op-edit-2');
    expect(ops[0]!.baseSeq).toBe(41);
    expect(ops[0]!.fields['status']).toBe('watched');

    api.onPushCall = null;
    api.respondWith = (req) => allApplied(req, 42);
    const second = await pushPending({ store, api, deviceId: 'dev-1' });

    expect(second.applied).toEqual(['op-edit-2']);
    expect(api.pushCalls[1]!.ops).toHaveLength(1);
    expect(api.pushCalls[1]!.ops[0]!.baseSeq).toBe(41);
    expect(api.pushCalls[1]!.ops[0]!.fields['status']).toBe('watched');
    ops = await readAll<OutboxOp>(store, 'outbox');
    expect(ops).toEqual([]);
  });
});
