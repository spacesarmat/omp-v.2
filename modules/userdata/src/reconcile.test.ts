/**
 * ADR-030 phase 1 Task 5: reconciliation CONTEXT scaffold (ADR-020 §16 /
 * ADR-030 D2.3). resolveReconciliation (map/rename) lands in Tasks 6-7.
 *
 * Spec authority: docs/knowledge ADR-020 §16 (map/rename resolution of the
 * device default profile), ADR-030 D2.3/D6.2a (never silently drop the
 * default-profile creation op).
 */

import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it } from 'vitest';
import { getReconciliationContext, resolveReconciliation } from './reconcile.js';
import type { ReconciliationResult } from './reconcile.js';
import { createProfile, ensureFirstProfile, getActiveProfileId, listProfiles } from './profiles.js';
import { UserDataStore } from './store.js';
import { pushPending } from './sync/pushQueue.js';
import { pullPending } from './sync/pull.js';
import { SyncServerSim } from './sync/simServer.testutil.js';
import { compositeKey } from './types.js';
import type {
  HistoryEvent,
  OutboxOp,
  PendingReconciliation,
  Profile,
  Progress,
  PushRequest,
  PushResponse,
  SyncApi,
} from './types.js';

const LOCAL_PROFILE: Profile = {
  profileId: 'local-1',
  kind: 'adult',
  name: 'Мой профиль',
  familyVisible: true,
  createdAt: 1,
};

const PENDING: PendingReconciliation = {
  opId: 'op-1',
  localProfileId: 'local-1',
  localName: 'мой профиль',
  rejectedAt: 1000,
};

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('aborted'));
    tx.onerror = () => reject(tx.error ?? new Error('error'));
  });
}

async function putProfile(store: UserDataStore, profile: Profile): Promise<void> {
  const tx = store.database.db.transaction('profiles', 'readwrite');
  tx.objectStore('profiles').put(profile);
  await txDone(tx);
}

/** Narrows a ReconciliationResult to the resolved branch (test helper). */
function resolved(
  result: ReconciliationResult,
): Extract<ReconciliationResult, { status: 'resolved' }> {
  if (result.status !== 'resolved') {
    throw new Error(`expected a resolved result, got: ${JSON.stringify(result)}`);
  }
  return result;
}

describe('getReconciliationContext (ADR-030 D2.3, phase 1 Task 5)', () => {
  let store: UserDataStore;

  beforeEach(async () => {
    store = new UserDataStore({ factory: new IDBFactory() });
    await store.init('acc1');
  });

  it('assembles the context: pending, local profile, name candidate and candidates', async () => {
    await putProfile(store, LOCAL_PROFILE);
    // Server-confirmed profiles carry a dataEpoch (server-assigned, delivered
    // by sync); srv-1 collides with the local name case-insensitively.
    await putProfile(store, {
      profileId: 'srv-1',
      kind: 'adult',
      name: 'МОЙ ПРОФИЛЬ',
      familyVisible: true,
      dataEpoch: 'E1',
      createdAt: 2,
    });
    await putProfile(store, {
      profileId: 'srv-2',
      kind: 'kids',
      name: 'Kids',
      familyVisible: false,
      dataEpoch: 'E2',
      createdAt: 3,
    });
    // Not server-confirmed (no dataEpoch yet): never a candidate.
    await putProfile(store, {
      profileId: 'srv-3',
      kind: 'adult',
      name: 'Other',
      familyVisible: true,
      createdAt: 4,
    });
    await store.setPendingReconciliation(PENDING);

    const ctx = await getReconciliationContext(store);

    expect(ctx?.pending).toEqual(PENDING);
    expect(ctx?.localProfile).toEqual(LOCAL_PROFILE);
    expect(ctx?.nameCandidate).toEqual({
      profileId: 'srv-1',
      name: 'МОЙ ПРОФИЛЬ',
      familyVisible: true,
      dataEpoch: 'E1',
    });
    expect(ctx?.candidates).toEqual([
      { profileId: 'srv-1', name: 'МОЙ ПРОФИЛЬ', familyVisible: true, dataEpoch: 'E1' },
      { profileId: 'srv-2', name: 'Kids', familyVisible: false, dataEpoch: 'E2' },
    ]);
  });

  it('same name WITHOUT dataEpoch is not a candidate (not server-confirmed)', async () => {
    await putProfile(store, LOCAL_PROFILE);
    await putProfile(store, {
      profileId: 'srv-x',
      kind: 'adult',
      name: 'мой профиль',
      familyVisible: true,
      createdAt: 2,
    });
    await store.setPendingReconciliation(PENDING);

    const ctx = await getReconciliationContext(store);

    expect(ctx?.nameCandidate).toBeUndefined();
    expect(ctx?.candidates).toEqual([]);
  });

  it('no pending reconciliation -> undefined (nothing to confirm)', async () => {
    expect(await getReconciliationContext(store)).toBeUndefined();
  });
});

// ---------- resolveReconciliation: MAP path (phase 1 Task 6) ----------

const LOCAL_ID = 'local-uuid';
const SRV_ID = 'srv-uuid';
const SRV_EPOCH = 'E-SRV';

async function putRow(store: UserDataStore, name: string, record: unknown): Promise<void> {
  const tx = store.database.db.transaction(name, 'readwrite');
  tx.objectStore(name).put(record);
  await txDone(tx);
}

async function readEntries<T>(store: UserDataStore, name: string): Promise<Array<[IDBValidKey, T]>> {
  const tx = store.database.db.transaction(name, 'readonly');
  const os = tx.objectStore(name);
  const keysReq = os.getAllKeys();
  const rowsReq = os.getAll();
  const [keys, rows] = await Promise.all([
    new Promise<IDBValidKey[]>((resolve, reject) => {
      keysReq.onsuccess = () => resolve(keysReq.result as IDBValidKey[]);
      keysReq.onerror = () => reject(keysReq.error);
    }),
    new Promise<T[]>((resolve, reject) => {
      rowsReq.onsuccess = () => resolve(rowsReq.result as T[]);
      rowsReq.onerror = () => reject(rowsReq.error);
    }),
  ]);
  await txDone(tx);
  return keys.map((key, i) => [key, rows[i] as T]);
}

function localProfileRow(): Profile {
  return { profileId: LOCAL_ID, kind: 'adult', name: 'Мой профиль', familyVisible: true, createdAt: 1 };
}

function serverProfileRow(): Profile {
  return {
    profileId: SRV_ID,
    kind: 'adult',
    name: 'Мой профиль',
    familyVisible: true,
    dataEpoch: SRV_EPOCH,
    createdAt: 2,
  };
}

function progressRow(profileId: string, positionMs: number): Progress {
  return {
    profileId,
    mediaType: 'movie',
    tmdbId: 550,
    season: 0,
    episode: 0,
    positionMs,
    durationMs: 100,
    completed: false,
    updatedAt: 1,
  };
}

function historyRow(profileId: string, eventId: string): HistoryEvent {
  return {
    eventId,
    profileId,
    mediaType: 'movie',
    tmdbId: 550,
    season: 0,
    episode: 0,
    positionMs: 1,
    durationMs: 100,
    completed: false,
    startedAt: 1,
    deviceId: 'dev-test',
  };
}

interface PendingSetup {
  store: UserDataStore;
  pending: PendingReconciliation;
}

/**
 * Seeds the FULL map matrix: local + server profile rows, one record and one
 * op per profile-scoped entity, the held creation op, a profile-update op and
 * account-level ops that must stay untouched.
 */
async function seedMatrix(): Promise<PendingSetup> {
  let counter = 0;
  const store = new UserDataStore({ factory: new IDBFactory(), randomId: () => `op-${(counter += 1)}` });
  await store.init('acc1');
  const pending: PendingReconciliation = {
    opId: 'op-1',
    localProfileId: LOCAL_ID,
    localName: 'Мой профиль',
    rejectedAt: 1000,
  };

  await putRow(store, 'profiles', localProfileRow());
  await putRow(store, 'profiles', serverProfileRow());
  await putRow(store, 'meta', { key: 'activeProfileId', value: LOCAL_ID });
  await putRow(store, 'meta', { key: 'defaultProfileId', value: LOCAL_ID });
  await store.setPendingReconciliation(pending);

  // 1: held creation op (the pending one).
  await store.enqueue({
    entity: 'profile',
    entityKey: LOCAL_ID,
    fields: { ...localProfileRow(), deleted: false },
  });
  await store.updateOutboxOp('op-1', { hold: 'reconciliation' });
  // 2-6: composite-key entities (progress/watchlist/favorites/ratings/prefs).
  await putRow(store, 'progress', progressRow(LOCAL_ID, 1));
  await store.enqueue({
    entity: 'progress',
    entityKey: compositeKey([LOCAL_ID, 'movie', 550, 0, 0]),
    fields: progressRow(LOCAL_ID, 1),
  });
  await putRow(store, 'watchlist', {
    profileId: LOCAL_ID,
    mediaType: 'movie',
    tmdbId: 7,
    addedAt: 1,
    status: 'added',
    updatedAt: 1,
  });
  await store.enqueue({
    entity: 'watchlist',
    entityKey: compositeKey([LOCAL_ID, 'movie', 7]),
    fields: {
      profileId: LOCAL_ID,
      mediaType: 'movie',
      tmdbId: 7,
      addedAt: 1,
      status: 'added',
      updatedAt: 1,
    },
  });
  await putRow(store, 'favorites', { profileId: LOCAL_ID, mediaType: 'movie', tmdbId: 9, addedAt: 1 });
  await store.enqueue({
    entity: 'favorites',
    entityKey: compositeKey([LOCAL_ID, 'movie', 9]),
    fields: { profileId: LOCAL_ID, mediaType: 'movie', tmdbId: 9, addedAt: 1 },
  });
  await putRow(store, 'ratings', { profileId: LOCAL_ID, mediaType: 'movie', tmdbId: 11, rating: 8 });
  await store.enqueue({
    entity: 'ratings',
    entityKey: compositeKey([LOCAL_ID, 'movie', 11]),
    fields: { profileId: LOCAL_ID, mediaType: 'movie', tmdbId: 11, rating: 8 },
  });
  await putRow(store, 'prefs', { profileId: LOCAL_ID, key: 'theme', value: 'dark' });
  await store.enqueue({
    entity: 'prefs',
    entityKey: compositeKey([LOCAL_ID, 'theme']),
    fields: { profileId: LOCAL_ID, key: 'theme', value: 'dark' },
  });
  // 7-8: scalar-key entities (history/listId): field-only re-key.
  await putRow(store, 'history', historyRow(LOCAL_ID, 'evt-1'));
  await store.enqueue({
    entity: 'history',
    entityKey: 'evt-1',
    fields: historyRow(LOCAL_ID, 'evt-1'),
  });
  await putRow(store, 'lists', { listId: 'l-1', profileId: LOCAL_ID, name: 'L', createdAt: 1 });
  await store.enqueue({
    entity: 'lists',
    entityKey: 'l-1',
    fields: { listId: 'l-1', profileId: LOCAL_ID, name: 'L', createdAt: 1 },
  });
  // 9: listItems (owner resolves via the parent list): untouched.
  await putRow(store, 'listItems', { listId: 'l-1', mediaType: 'movie', tmdbId: 550, addedAt: 1 });
  await store.enqueue({
    entity: 'listItems',
    entityKey: compositeKey(['l-1', 'movie', 550]),
    fields: { listId: 'l-1', mediaType: 'movie', tmdbId: 550, addedAt: 1 },
  });
  // 10-11: account-level (torrents/links): untouched.
  await putRow(store, 'torrents', { infohash: 'ih-1', title: 'T', sizeBytes: 1, addedAt: 1 });
  await store.enqueue({
    entity: 'torrent',
    entityKey: 'ih-1',
    fields: { infohash: 'ih-1', title: 'T', sizeBytes: 1 },
  });
  await store.enqueue({
    entity: 'torrentMediaLinks',
    entityKey: compositeKey(['ih-1', 'movie', 550, 0, 0]),
    fields: { infohash: 'ih-1', mediaType: 'movie', tmdbId: 550, season: 0, episode: 0 },
  });
  // 12: profile-update op under the local UUID: dropped + audited.
  await store.enqueue({
    entity: 'profile',
    entityKey: LOCAL_ID,
    fields: { ...localProfileRow(), name: 'Мой профиль 2' },
  });

  return { store, pending };
}

describe('resolveReconciliation map (ADR-020 §16, phase 1 Task 6)', () => {
  it('full matrix: records re-keyed/updated, ops dropped/rekeyed/stamped, meta repointed, pending cleared', async () => {
    const { store } = await seedMatrix();

    const result = resolved(
      await resolveReconciliation(store, {
        kind: 'map',
        serverProfileId: SRV_ID,
        targetFamilyVisible: true,
      }),
    );

    expect(result.kind).toBe('map');
    expect(result.effectiveProfileId).toBe(SRV_ID);

    // Composite-key rows re-keyed under the server UUID (field too).
    const progress = await readEntries<Progress>(store, 'progress');
    expect(progress).toHaveLength(1);
    expect(progress[0]![0]).toEqual([SRV_ID, 'movie', 550, 0, 0]);
    expect(progress[0]![1].profileId).toBe(SRV_ID);
    for (const name of ['watchlist', 'favorites', 'ratings']) {
      const entries = await readEntries<Record<string, unknown>>(store, name);
      expect(entries).toHaveLength(1);
      expect((entries[0]![0] as unknown[])[0]).toBe(SRV_ID);
      expect(entries[0]![1]['profileId']).toBe(SRV_ID);
    }
    const prefs = await readEntries<Record<string, unknown>>(store, 'prefs');
    expect(prefs).toHaveLength(1);
    expect(prefs[0]![0]).toEqual([SRV_ID, 'theme']);
    expect(prefs[0]![1]['profileId']).toBe(SRV_ID);

    // Scalar-key rows: profileId field updated, record key preserved.
    const history = await readEntries<HistoryEvent>(store, 'history');
    expect(history[0]![0]).toBe('evt-1');
    expect(history[0]![1].profileId).toBe(SRV_ID);
    const lists = await readEntries<Record<string, unknown>>(store, 'lists');
    expect(lists[0]![0]).toBe('l-1');
    expect(lists[0]![1]['profileId']).toBe(SRV_ID);

    // listItems + torrents untouched.
    const items = await readEntries<Record<string, unknown>>(store, 'listItems');
    expect(items[0]![0]).toEqual(['l-1', 'movie', 550]);
    const torrents = await readEntries<Record<string, unknown>>(store, 'torrents');
    expect(torrents[0]![0]).toBe('ih-1');

    // Local profile row removed; the server row stays.
    const profiles = await readEntries<Profile>(store, 'profiles');
    expect(profiles.map(([, row]) => row.profileId)).toEqual([SRV_ID]);

    // Meta repointed; pending cleared.
    expect(await getActiveProfileId(store)).toBe(SRV_ID);
    expect(await store.getDefaultProfileId()).toBe(SRV_ID);
    expect(await store.getPendingReconciliation()).toBeUndefined();

    // Outbox: creation-op + profile-update op dropped with audit entries;
    // dependent ops rekeyed under FRESH op ids (CodeRabbit Major PR #55: a
    // stale push snapshot must never ack-delete the re-keyed op by its old
    // id); account-level ops untouched.
    expect(result.droppedOpIds).toEqual(['op-1', 'op-12']);
    const log = await store.listRejectedLog();
    expect(log).toHaveLength(2);
    expect(log.every((e) => e.code === 'RECONCILED_MAPPED')).toBe(true);
    expect(log.map((e) => e.opId).sort()).toEqual(['op-1', 'op-12']);

    const ops = await readEntries<OutboxOp>(store, 'outbox');
    const byId = new Map(ops.map(([key, op]) => [String(key), op]));
    // Dropped ops AND the OLD re-keyed ids are all gone: re-keyed ops moved to
    // fresh identities, so none of their original ids may survive.
    for (const gone of ['op-1', 'op-2', 'op-3', 'op-4', 'op-5', 'op-6', 'op-7', 'op-8', 'op-12']) {
      expect(byId.has(gone)).toBe(false);
    }
    // The 7 re-keyed ops live under fresh ids and carry the server profile.
    const rekeyed = ops.filter(([, op]) => op.fields['profileId'] === SRV_ID);
    expect(rekeyed).toHaveLength(7);
    expect(rekeyed.map(([, op]) => op.opId).sort()).toEqual([...result.rekeyedOpIds].sort());
    const rekeyedOf = (entity: string): OutboxOp => {
      const found = rekeyed.find(([, op]) => op.entity === entity);
      if (found === undefined) {
        throw new Error(`re-keyed op not found for entity: ${entity}`);
      }
      return found[1];
    };
    // Placeholder progress/history ops stamped with the server epoch (pushable).
    expect(rekeyedOf('progress').profileDataEpoch).toBe(SRV_EPOCH);
    expect(rekeyedOf('progress').entityKey).toBe(compositeKey([SRV_ID, 'movie', 550, 0, 0]));
    expect(rekeyedOf('history').profileDataEpoch).toBe(SRV_EPOCH);
    expect(rekeyedOf('history').entityKey).toBe('evt-1');
    expect(rekeyedOf('history').fields['profileId']).toBe(SRV_ID);
    // Composite ops re-keyed.
    expect(rekeyedOf('watchlist').entityKey).toBe(compositeKey([SRV_ID, 'movie', 7]));
    expect(rekeyedOf('prefs').entityKey).toBe(compositeKey([SRV_ID, 'theme']));
    // Untouched ops keep their shape (no profileId -> not re-keyed).
    expect(byId.get('op-9')?.entityKey).toBe(compositeKey(['l-1', 'movie', 550]));
    expect(byId.get('op-10')?.entityKey).toBe('ih-1');
    expect(byId.get('op-11')?.entityKey).toBe(compositeKey(['ih-1', 'movie', 550, 0, 0]));
  });

  it('key conflict: the server-delivered row wins, the local duplicate is dropped', async () => {
    const { store } = await seedMatrix();
    // Server already delivered the same logical progress row (pull).
    await putRow(store, 'progress', progressRow(SRV_ID, 999));

    const result = resolved(
      await resolveReconciliation(store, {
        kind: 'map',
        serverProfileId: SRV_ID,
        targetFamilyVisible: true,
      }),
    );

    const progress = await readEntries<Progress>(store, 'progress');
    expect(progress).toHaveLength(1);
    expect(progress[0]![0]).toEqual([SRV_ID, 'movie', 550, 0, 0]);
    expect(progress[0]![1].positionMs).toBe(999); // server version kept (LWW / server is arbiter)

    // Group H (PR #55): the op whose row was LOST to the server duplicate is
    // dropped with its own audit code - NOT re-keyed/stamped (that would
    // resurrect local data the decision discarded, and a pure existence check
    // in the outbox loop cannot see it: re-keyed rows exist under the server
    // key too).
    expect(result.droppedOpIds).toContain('op-2');
    expect(result.rekeyedOpIds).not.toContain('op-2');
    const ops = await readEntries<OutboxOp>(store, 'outbox');
    expect(ops.some(([, op]) => op.opId === 'op-2')).toBe(false);
    const log = await store.listRejectedLog();
    expect(log.find((e) => e.opId === 'op-2')?.code).toBe('RECONCILED_MAPPED_SERVER_WINS');

    // The next push sends only the server-won value: no progress op for the
    // duplicate row goes on the wire.
    const pushCalls: PushRequest[] = [];
    const api: SyncApi = {
      push: (req) => {
        pushCalls.push(req);
        return Promise.resolve<PushResponse>({
          results: req.ops.map((op) => ({ opId: op.opId, status: 'applied', seq: 1 })),
          cursor: 1,
        });
      },
      pull: () => Promise.reject(new Error('not needed')),
      bootstrap: () => Promise.reject(new Error('not needed')),
    };
    const outcome = await pushPending({ store, api, deviceId: 'dev-1' });
    expect(outcome.applied).not.toContain('op-2');
    const sentKeys = pushCalls[0]!.ops.map((op) => op.entityKey);
    expect(sentKeys).not.toContain(compositeKey([SRV_ID, 'movie', 550, 0, 0]));
  });

  it('stamping unblocks the push: the stamped op goes on the wire under the server UUID', async () => {
    const { store } = await seedMatrix();
    const pushCalls: PushRequest[] = [];
    const api: SyncApi = {
      push: (req) => {
        pushCalls.push(req);
        return Promise.resolve<PushResponse>({
          results: req.ops.map((op) => ({ opId: op.opId, status: 'applied', seq: 1 })),
          cursor: 1,
        });
      },
      pull: () => Promise.reject(new Error('not needed')),
      bootstrap: () => Promise.reject(new Error('not needed')),
    };

    const mapResult = resolved(
      await resolveReconciliation(store, {
        kind: 'map',
        serverProfileId: SRV_ID,
        targetFamilyVisible: true,
      }),
    );
    const outcome = await pushPending({ store, api, deviceId: 'dev-1' });

    // Everything except the dropped creation/update ops goes on the wire. The
    // re-keyed ops travel under their FRESH ids (CodeRabbit Major PR #55), so
    // the stamped placeholders (progress, history) are included too.
    expect(outcome.applied).toHaveLength(10);
    const rekeyedSet = new Set(mapResult.rekeyedOpIds);
    expect(outcome.applied.filter((id) => rekeyedSet.has(id))).toHaveLength(7);
    // Untouched account-level / list-owned ops keep their ids; the dropped
    // creation/update ops never go on the wire.
    expect(outcome.applied).toContain('op-9');
    expect(outcome.applied).toContain('op-10');
    expect(outcome.applied).toContain('op-11');
    expect(outcome.applied).not.toContain('op-1');
    expect(outcome.applied).not.toContain('op-12');
    const sent = pushCalls[0]!;
    const progressOp = sent.ops.find((op) => op.entity === 'progress');
    expect(progressOp?.entityKey).toBe(compositeKey([SRV_ID, 'movie', 550, 0, 0]));
    expect(progressOp?.profileDataEpoch).toBe(SRV_EPOCH);
  });

  it('a stale ack of the OLD opId cannot delete the re-keyed op (CodeRabbit Major PR #55)', async () => {
    const { store } = await seedMatrix();
    // The watchlist op sits under the local UUID as op-3; a concurrent push
    // could snapshot it THERE before the map runs (the finding's interleaving).
    const staleOpId = 'op-3';
    const result = resolved(
      await resolveReconciliation(store, {
        kind: 'map',
        serverProfileId: SRV_ID,
        targetFamilyVisible: true,
      }),
    );
    // The map re-keyed the watchlist op under a FRESH opId, so a stale snapshot
    // of the old id can never acknowledge-delete it.
    const opsAfterMap = await readEntries<OutboxOp>(store, 'outbox');
    const rekeyedWatchlist = opsAfterMap.find(([, op]) => op.entity === 'watchlist');
    expect(rekeyedWatchlist).toBeDefined();
    const freshOpId = rekeyedWatchlist![1].opId;
    expect(freshOpId).not.toBe(staleOpId);
    expect(result.rekeyedOpIds).toContain(freshOpId);
    // The stale snapshot's acknowledgment now arrives for the OLD opId.
    await store.ackOps([staleOpId]);
    // The re-keyed op SURVIVES: the stale ack is a no-op against the fresh id.
    const opsAfterAck = await readEntries<OutboxOp>(store, 'outbox');
    expect(opsAfterAck.some(([, op]) => op.opId === freshOpId)).toBe(true);
    expect(opsAfterAck.some(([, op]) => op.opId === staleOpId)).toBe(false);
    // The survivor still points at the server profile (deliverable to target).
    const survivor = opsAfterAck.find(([, op]) => op.opId === freshOpId);
    expect(survivor![1].fields['profileId']).toBe(SRV_ID);
    expect(survivor![1].entityKey).toBe(compositeKey([SRV_ID, 'movie', 7]));
  });

  it('validation: no pending / missing / deleted / epoch-less / self target -> throw, state unchanged', async () => {
    // No pending.
    const empty = new UserDataStore({ factory: new IDBFactory() });
    await empty.init('acc1');
    await expectCode(
      resolveReconciliation(empty, {
        kind: 'map',
        serverProfileId: SRV_ID,
        targetFamilyVisible: true,
      }),
      'RECONCILIATION_NOT_PENDING',
    );

    // Missing target.
    const missing = await seedMatrix();
    await expectCode(
      resolveReconciliation(missing.store, {
        kind: 'map',
        serverProfileId: 'nope',
        targetFamilyVisible: true,
      }),
      'PROFILE_NOT_FOUND',
    );

    // Deleted target.
    const deleted = await seedMatrix();
    await putRow(deleted.store, 'profiles', { ...serverProfileRow(), deleted: true });
    await expectCode(
      resolveReconciliation(deleted.store, {
        kind: 'map',
        serverProfileId: SRV_ID,
        targetFamilyVisible: true,
      }),
      'PROFILE_NOT_FOUND',
    );

    // Epoch-less target (not server-confirmed).
    const noEpoch = await seedMatrix();
    await putRow(noEpoch.store, 'profiles', { ...serverProfileRow(), dataEpoch: undefined });
    await expectCode(
      resolveReconciliation(noEpoch.store, {
        kind: 'map',
        serverProfileId: SRV_ID,
        targetFamilyVisible: true,
      }),
      'INVALID_INPUT',
    );

    // Target == local profile.
    const self = await seedMatrix();
    await expectCode(
      resolveReconciliation(self.store, {
        kind: 'map',
        serverProfileId: LOCAL_ID,
        targetFamilyVisible: true,
      }),
      'INVALID_INPUT',
    );

    // Nothing changed in any case: pending intact, creation op still held.
    for (const seeded of [missing, deleted, noEpoch, self]) {
      expect(await seeded.store.getPendingReconciliation()).toEqual({
        opId: 'op-1',
        localProfileId: LOCAL_ID,
        localName: 'Мой профиль',
        rejectedAt: 1000,
      });
      const ops = await readEntries<OutboxOp>(seeded.store, 'outbox');
      expect(ops.find(([, op]) => op.opId === 'op-1')?.[1].hold).toBe('reconciliation');
    }
  });

  it('E2E (Finding E): two devices, offline default-profile collision, map resolves without silent loss', async () => {
    const server = new SyncServerSim();
    let aCounter = 0;
    let bCounter = 0;
    const storeA = new UserDataStore({
      factory: new IDBFactory(),
      randomId: () => `op-a-${(aCounter += 1)}`,
    });
    const storeB = new UserDataStore({
      factory: new IDBFactory(),
      randomId: () => `op-b-${(bCounter += 1)}`,
    });
    await storeA.init('acc1');
    await storeB.init('acc1');
    const apiFor = (target: SyncServerSim): SyncApi => ({
      push: (req) => target.push(req),
      pull: (cursor, limit, generation) => target.pull(cursor, limit, generation),
      bootstrap: () => target.bootstrap(),
    });
    const apiA = apiFor(server);
    const apiB = apiFor(server);

    // A is offline: default profile + progress (no epoch known).
    const localProfile = await ensureFirstProfile(storeA);
    await storeA.putProgress(progressRow(localProfile.profileId, 1));

    // B creates the same profile name and pushes it. Profile ops carry a
    // UUID opId (profiles.ts randomId), so the id is read dynamically.
    const bProfile = await createProfile(storeB, { kind: 'adult', name: 'Мой профиль' });
    const pushedB = await pushPending({ store: storeB, api: apiB, deviceId: 'dev-b' });
    expect(pushedB.applied).toHaveLength(1);

    // A pushes: NAME_TAKEN on the DEFAULT profile -> hold + pending (never dropped).
    const held = await pushPending({ store: storeA, api: apiA, deviceId: 'dev-a' });
    expect(held.held).toHaveLength(1);
    const heldOpId = held.held[0]!.opId;
    expect(held.held[0]!.hold).toBe('reconciliation');
    expect(await storeA.listRejectedLog()).toEqual([]);

    // A pulls B's profile (server-confirmed, dataEpoch assigned by the server).
    await pullPending(apiA, storeA);
    const ctx = await getReconciliationContext(storeA);
    expect(ctx?.nameCandidate?.profileId).toBe(bProfile.profileId);
    expect(typeof ctx?.nameCandidate?.dataEpoch).toBe('string');

    // Explicit user decision: map the local data onto B's profile.
    const result = resolved(
      await resolveReconciliation(storeA, {
        kind: 'map',
        serverProfileId: bProfile.profileId,
        targetFamilyVisible: true, // B's profile is adult-kind => familyVisible
      }),
    );
    expect(result.effectiveProfileId).toBe(bProfile.profileId);
    expect(result.droppedOpIds).toEqual([heldOpId]);

    // The local default profile is gone; meta points at the server profile.
    expect((await listProfiles(storeA)).map((p) => p.profileId)).toEqual([bProfile.profileId]);
    expect(await getActiveProfileId(storeA)).toBe(bProfile.profileId);
    expect(await storeA.getDefaultProfileId()).toBe(bProfile.profileId);

    // The dependent progress op was stamped + re-keyed: the next push applies
    // it (its opId comes from the store counter - profile ops use UUID ids).
    const pushed = await pushPending({ store: storeA, api: apiA, deviceId: 'dev-a' });
    expect(pushed.applied).toHaveLength(1);
    expect(pushed.held).toEqual([]);
    expect(await readEntries<OutboxOp>(storeA, 'outbox')).toHaveLength(0);
    const rows = await readEntries<Progress>(storeA, 'progress');
    expect(rows.map(([, row]) => row.profileId)).toEqual([bProfile.profileId]);
    expect(rows[0]![0]).toEqual([bProfile.profileId, 'movie', 550, 0, 0]);
  });

  it('E2E (Finding E / k0c): a watchlist op under an unconfirmed default profile stays OFF the wire, is re-keyed by the map, applied next push', async () => {
    const server = new SyncServerSim();
    let aCounter = 0;
    let bCounter = 0;
    const storeA = new UserDataStore({
      factory: new IDBFactory(),
      randomId: () => `op-a-${(aCounter += 1)}`,
    });
    const storeB = new UserDataStore({
      factory: new IDBFactory(),
      randomId: () => `op-b-${(bCounter += 1)}`,
    });
    await storeA.init('acc1');
    await storeB.init('acc1');
    const pushCallsA: PushRequest[] = [];
    const apiFor = (target: SyncServerSim, record: PushRequest[] | null): SyncApi => ({
      push: (req) => {
        record?.push(req);
        return target.push(req);
      },
      pull: (cursor, limit, generation) => target.pull(cursor, limit, generation),
      bootstrap: () => target.bootstrap(),
    });
    const apiA = apiFor(server, pushCallsA);
    const apiB = apiFor(server, null);

    // B creates the colliding profile name and pushes it.
    const bProfile = await createProfile(storeB, { kind: 'adult', name: 'Мой профиль' });
    expect((await pushPending({ store: storeB, api: apiB, deviceId: 'dev-b' })).applied).toHaveLength(1);

    // A is offline: the default profile (row + creation op) AND a watchlist
    // add under the local UUID - the dependent write the gate must protect.
    const localProfile = await ensureFirstProfile(storeA);
    const localId = localProfile.profileId;
    const watchlistKey = compositeKey([localId, 'movie', 7]);
    await putRow(storeA, 'watchlist', {
      profileId: localId,
      mediaType: 'movie',
      tmdbId: 7,
      addedAt: 1,
      status: 'added',
      updatedAt: 1,
    });
    await storeA.enqueue({
      entity: 'watchlist',
      entityKey: watchlistKey,
      fields: {
        profileId: localId,
        mediaType: 'movie',
        tmdbId: 7,
        addedAt: 1,
        status: 'added',
        updatedAt: 1,
      },
    });

    // A pushes: the creation is rejected NAME_TAKEN -> held; the watchlist op
    // stays OFF the wire (gated: the profile's epoch is unconfirmed) and is
    // reported on the awaitingEpoch channel - NOT acked, NOT committed
    // server-side under the local UUID.
    const held = await pushPending({ store: storeA, api: apiA, deviceId: 'dev-a' });
    expect(held.held).toHaveLength(1);
    expect(held.held[0]!.hold).toBe('reconciliation');
    expect(held.applied).toEqual([]);
    expect(held.awaitingEpoch).toHaveLength(1);
    const watchlistOpId = held.awaitingEpoch[0]!;
    expect(pushCallsA).toHaveLength(1);
    expect(pushCallsA[0]!.ops.map((op) => op.entity)).toEqual(['profile']);
    expect(server.revisionCount('watchlist', watchlistKey)).toBe(0);

    // The gated op stays in the outbox UNTOUCHED (no hold, no re-key yet).
    const gatedOps = await readEntries<OutboxOp>(storeA, 'outbox');
    const gated = gatedOps.find(([, op]) => op.opId === watchlistOpId);
    expect(gated?.[1].entityKey).toBe(watchlistKey);
    expect(gated?.[1].hold).toBeUndefined();

    // A pulls B's profile (server-confirmed) and maps the local data onto it.
    await pullPending(apiA, storeA);
    const result = resolved(
      await resolveReconciliation(storeA, {
        kind: 'map',
        serverProfileId: bProfile.profileId,
        targetFamilyVisible: true, // B's profile is adult-kind => familyVisible
      }),
    );
    expect(result.effectiveProfileId).toBe(bProfile.profileId);

    // The map re-keyed the watchlist op + row under the server UUID under a
    // FRESH opId (CodeRabbit Major PR #55: a stale push snapshot must never
    // ack-delete it by the old id); the next push applies it (the server
    // profile's epoch is confirmed -> no gate).
    expect(result.rekeyedOpIds).toHaveLength(1);
    expect(result.rekeyedOpIds[0]).not.toBe(watchlistOpId);
    const pushed = await pushPending({ store: storeA, api: apiA, deviceId: 'dev-a' });
    expect(pushed.applied).toEqual(result.rekeyedOpIds);
    expect(pushed.held).toEqual([]);
    expect(pushed.awaitingEpoch).toEqual([]);
    expect(await readEntries<OutboxOp>(storeA, 'outbox')).toHaveLength(0);
    const watchlistRows = await readEntries<{ profileId: string }>(storeA, 'watchlist');
    expect(watchlistRows.map(([, row]) => row.profileId)).toEqual([bProfile.profileId]);
    expect(watchlistRows[0]![0]).toEqual([bProfile.profileId, 'movie', 7]);
    expect(server.revisionCount('watchlist', compositeKey([bProfile.profileId, 'movie', 7]))).toBe(1);
  });

  it('k0X: moved epoch-less progress/history rows are stamped with the target epoch; existing epochs preserved', async () => {
    const { store } = await seedMatrix();
    // An extra progress row that ALREADY carries an epoch: the map must NOT
    // rebase it (without a stamp a later live wipe marker would SKIP the
    // epoch-less rows while removing identical activity under the target
    // epoch - the survivor would contradict the server).
    await putRow(store, 'progress', { ...progressRow(LOCAL_ID, 2), tmdbId: 777, dataEpoch: 'E-OLD' });

    resolved(
      await resolveReconciliation(store, {
        kind: 'map',
        serverProfileId: SRV_ID,
        targetFamilyVisible: true,
      }),
    );

    // The epoch-less seed progress row moved under the server key AND carries
    // the target's live epoch.
    const progress = await readEntries<Progress>(store, 'progress');
    const byTmdb = new Map(progress.map(([, row]) => [row.tmdbId, row]));
    expect(byTmdb.get(550)!.profileId).toBe(SRV_ID);
    expect(byTmdb.get(550)!.dataEpoch).toBe(SRV_EPOCH);
    // The pre-epoch'd row keeps its OWN epoch.
    expect(byTmdb.get(777)!.profileId).toBe(SRV_ID);
    expect(byTmdb.get(777)!.dataEpoch).toBe('E-OLD');

    // The epoch-less history row (scalar-key store) is stamped the same way.
    const history = await readEntries<HistoryEvent>(store, 'history');
    expect(history).toHaveLength(1);
    expect(history[0]![1].profileId).toBe(SRV_ID);
    expect(history[0]![1].dataEpoch).toBe(SRV_EPOCH);
  });
});

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
  } catch (err) {
    expect((err as Error).name).toBe('UserDataError');
    expect((err as { code?: string }).code).toBe(code);
    return;
  }
  throw new Error(`expected rejection with code ${code}`);
}

// ---------- resolveReconciliation: RENAME path (phase 1 Task 7) ----------

const V4_OP_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const RENAME_LOCAL_ID = 'local-rename-1';
const RENAME_HELD_OP = 'held-op-1';

interface RenameSetup {
  store: UserDataStore;
  localProfileId: string;
  heldOpId: string;
}

/**
 * Seeds a pending rename scenario: local default profile, its held creation
 * op (explicit opId), a pending reconciliation; optionally a server-confirmed
 * profile with a given name (collision target) and/or a stale profile-update
 * op under the local UUID. The store uses the DEFAULT randomId (v4 opIds).
 */
async function seedRename(
  opts: { serverName?: string; withUpdateOp?: boolean } = {},
): Promise<RenameSetup> {
  const store = new UserDataStore({ factory: new IDBFactory() });
  await store.init('acc1');
  const localRow: Profile = {
    profileId: RENAME_LOCAL_ID,
    kind: 'adult',
    name: 'Мой профиль',
    familyVisible: true,
    createdAt: 1,
  };
  await putRow(store, 'profiles', localRow);
  await putRow(store, 'meta', { key: 'defaultProfileId', value: RENAME_LOCAL_ID });
  await store.enqueue({
    entity: 'profile',
    entityKey: RENAME_LOCAL_ID,
    fields: { ...localRow, deleted: false },
    opId: RENAME_HELD_OP,
  });
  await store.updateOutboxOp(RENAME_HELD_OP, { hold: 'reconciliation' });
  await store.setPendingReconciliation({
    opId: RENAME_HELD_OP,
    localProfileId: RENAME_LOCAL_ID,
    localName: 'Мой профиль',
    rejectedAt: 1000,
  });
  if (opts.serverName !== undefined) {
    await putRow(store, 'profiles', {
      profileId: 'srv-rename-1',
      kind: 'adult',
      name: opts.serverName,
      familyVisible: true,
      dataEpoch: 'E-SRV',
      createdAt: 2,
    });
  }
  if (opts.withUpdateOp === true) {
    await store.enqueue({
      entity: 'profile',
      entityKey: RENAME_LOCAL_ID,
      fields: { ...localRow, name: 'Мой профиль 2' },
    });
  }
  return { store, localProfileId: RENAME_LOCAL_ID, heldOpId: RENAME_HELD_OP };
}

describe('resolveReconciliation rename (ADR-020 §16c, phase 1 Task 7)', () => {
  it('happy: row renamed, old op replaced by a fresh v4 creation op, pending cleared', async () => {
    const { store, localProfileId, heldOpId } = await seedRename();

    const result = resolved(
      await resolveReconciliation(store, {
        kind: 'rename',
        newName: 'Мой профиль 2',
      }),
    );

    expect(result.kind).toBe('rename');
    expect(result.status).toBe('resolved');
    expect(result.effectiveProfileId).toBe(localProfileId);
    expect(result.droppedOpIds).toEqual([heldOpId]);

    // The local profile row is renamed in place (UUID unchanged - F1).
    const rows = await readEntries<Profile>(store, 'profiles');
    expect(rows).toHaveLength(1);
    expect(rows[0]![1].name).toBe('Мой профиль 2');
    expect(typeof rows[0]![1].updatedAt).toBe('number');

    // Exactly one op remains: the fresh creation op under the LOCAL UUID.
    const ops = await readEntries<OutboxOp>(store, 'outbox');
    expect(ops).toHaveLength(1);
    const newOp = ops[0]![1];
    expect(newOp.opId).not.toBe(heldOpId);
    expect(newOp.opId).toMatch(V4_OP_ID); // Q4: opId stays v4
    expect(result.rekeyedOpIds).toEqual([newOp.opId]);
    expect(newOp.entity).toBe('profile');
    expect(newOp.entityKey).toBe(localProfileId);
    expect(newOp.fields['name']).toBe('Мой профиль 2');
    expect(newOp.hold).toBeUndefined();

    // Audit trail + pending cleared.
    const log = await store.listRejectedLog();
    expect(log).toHaveLength(1);
    expect(log[0]!.code).toBe('RECONCILED_RENAMED');
    expect(log[0]!.opId).toBe(heldOpId);
    expect(await store.getPendingReconciliation()).toBeUndefined();
  });

  it('stale profile-update ops under the local UUID are replaced too', async () => {
    const { store, heldOpId } = await seedRename({ withUpdateOp: true });

    const result = resolved(
      await resolveReconciliation(store, {
        kind: 'rename',
        newName: 'Новое имя',
      }),
    );

    // Only the fresh creation op remains: the stale update op (old name)
    // must NOT survive and re-push the old name after the rename.
    const ops = await readEntries<OutboxOp>(store, 'outbox');
    expect(ops).toHaveLength(1);
    expect(ops[0]![1].fields['name']).toBe('Новое имя');
    expect(result.droppedOpIds).toHaveLength(2);
    expect(result.droppedOpIds).toContain(heldOpId);
    const log = await store.listRejectedLog();
    expect(log).toHaveLength(2);
    expect(log.every((e) => e.code === 'RECONCILED_RENAMED')).toBe(true);
  });

  it('rename -> push applies in the sim (no collision); pull delivers the profile with dataEpoch', async () => {
    const server = new SyncServerSim();
    const { store, localProfileId } = await seedRename();
    const apiA: SyncApi = {
      push: (req) => server.push(req),
      pull: (cursor, limit, generation) => server.pull(cursor, limit, generation),
      bootstrap: () => server.bootstrap(),
    };

    const result = resolved(
      await resolveReconciliation(store, {
        kind: 'rename',
        newName: 'Мой профиль 2',
      }),
    );
    const pushed = await pushPending({ store, api: apiA, deviceId: 'dev-a' });
    expect(pushed.applied).toEqual([result.rekeyedOpIds[0]]);

    // A second device pulls the renamed profile (server-confirmed epoch).
    const storeB = new UserDataStore({ factory: new IDBFactory() });
    await storeB.init('acc1');
    const apiB: SyncApi = {
      push: () => Promise.reject(new Error('push not needed')),
      pull: (cursor, limit, generation) => server.pull(cursor, limit, generation),
      bootstrap: () => server.bootstrap(),
    };
    await pullPending(apiB, storeB);
    const profilesB = await listProfiles(storeB);
    expect(profilesB.map((p) => p.profileId)).toEqual([localProfileId]);
    expect(profilesB[0]!.name).toBe('Мой профиль 2');
    expect(typeof profilesB[0]!.dataEpoch).toBe('string');
  });

  it('collision with a server-confirmed name -> PROFILE_NAME_TAKEN, state unchanged', async () => {
    const { store, heldOpId } = await seedRename({ serverName: 'Занято имя' });

    await expectCode(
      resolveReconciliation(store, { kind: 'rename', newName: '  занято имя ' }),
      'PROFILE_NAME_TAKEN',
    );

    const rows = await readEntries<Profile>(store, 'profiles');
    expect(rows.find(([, row]) => row.profileId === RENAME_LOCAL_ID)![1].name).toBe(
      'Мой профиль',
    );
    const ops = await readEntries<OutboxOp>(store, 'outbox');
    expect(ops.find(([, op]) => op.opId === heldOpId)![1].hold).toBe('reconciliation');
    expect((await store.getPendingReconciliation())?.opId).toBe(heldOpId);
  });

  it('collision with an OFFLINE-created (epoch-less) profile name -> PROFILE_NAME_TAKEN (CodeRabbit Minor PR #55)', async () => {
    const { store, heldOpId } = await seedRename();
    // An offline-created profile WITHOUT a dataEpoch (never synced/confirmed).
    // It must block the name just as a server-confirmed one does - the local
    // uniqueness contract (createProfile) covers EVERY live profile.
    await putRow(store, 'profiles', {
      profileId: 'offline-collision',
      kind: 'adult',
      name: 'Занято имя',
      familyVisible: true,
      createdAt: 1,
    });

    await expectCode(
      resolveReconciliation(store, { kind: 'rename', newName: '  занято имя ' }),
      'PROFILE_NAME_TAKEN',
    );

    // State unchanged: the local profile keeps its name, the held op stays
    // held, and the pending decision stays in place.
    const rows = await readEntries<Profile>(store, 'profiles');
    expect(rows.find(([, row]) => row.profileId === RENAME_LOCAL_ID)![1].name).toBe(
      'Мой профиль',
    );
    const ops = await readEntries<OutboxOp>(store, 'outbox');
    expect(ops.find(([, op]) => op.opId === heldOpId)![1].hold).toBe('reconciliation');
    expect((await store.getPendingReconciliation())?.opId).toBe(heldOpId);
  });

  it('validation: empty / too-long name -> INVALID_INPUT; no pending -> RECONCILIATION_NOT_PENDING', async () => {
    const { store } = await seedRename();
    await expectCode(
      resolveReconciliation(store, { kind: 'rename', newName: '   ' }),
      'INVALID_INPUT',
    );
    await expectCode(
      resolveReconciliation(store, { kind: 'rename', newName: 'x'.repeat(41) }),
      'INVALID_INPUT',
    );

    const empty = new UserDataStore({ factory: new IDBFactory() });
    await empty.init('acc1');
    await expectCode(
      resolveReconciliation(empty, { kind: 'rename', newName: 'Ок' }),
      'RECONCILIATION_NOT_PENDING',
    );
  });
});

// ---------- resolveReconciliation: atomicity & stale-decision guards ----------
// (Greptile P1 «not safe to merge» + CodeRabbit Majors, PR #55: the pending
// decision is re-checked inside the write transaction, every throw aborts the
// whole transaction, and a target visibility change requires a fresh confirm.)

describe('resolveReconciliation atomicity guards (PR #55 review fixes)', () => {
  it('map: pending REPLACED while the decision is in flight -> RECONCILIATION_STALE, nothing moved', async () => {
    const { store, pending } = await seedMatrix();
    const replacement: PendingReconciliation = { ...pending, rejectedAt: 2000 };

    // Start the resolve WITHOUT awaiting: it suspends at its first read of
    // the pending record. Replacing the pending mid-flight must be caught by
    // the in-transaction re-check - the stale decision may not mutate anything.
    const inflight = resolveReconciliation(store, {
      kind: 'map',
      serverProfileId: SRV_ID,
      targetFamilyVisible: true,
    });
    inflight.catch(() => undefined); // attach early: no unhandled-rejection window
    await store.setPendingReconciliation(replacement);
    await expectCode(inflight, 'RECONCILIATION_STALE');

    // Nothing moved; the REPLACEMENT pending is intact.
    expect(await store.getPendingReconciliation()).toEqual(replacement);
    const progress = await readEntries<Progress>(store, 'progress');
    expect(progress[0]![0]).toEqual([LOCAL_ID, 'movie', 550, 0, 0]);
    const profiles = await readEntries<Profile>(store, 'profiles');
    expect(profiles.map(([, row]) => row.profileId).sort()).toEqual([LOCAL_ID, SRV_ID]);
    expect(await getActiveProfileId(store)).toBe(LOCAL_ID);
    const ops = await readEntries<OutboxOp>(store, 'outbox');
    expect(ops.find(([, op]) => op.opId === 'op-1')?.[1].hold).toBe('reconciliation');
  });

  it('rename: pending REPLACED while the decision is in flight -> RECONCILIATION_STALE, row not renamed', async () => {
    const { store, localProfileId, heldOpId } = await seedRename();
    const replacement: PendingReconciliation = {
      opId: heldOpId,
      localProfileId,
      localName: 'Мой профиль',
      rejectedAt: 2000,
    };

    const inflight = resolveReconciliation(store, { kind: 'rename', newName: 'Новое имя' });
    inflight.catch(() => undefined);
    await store.setPendingReconciliation(replacement);
    await expectCode(inflight, 'RECONCILIATION_STALE');

    const rows = await readEntries<Profile>(store, 'profiles');
    expect(rows.find(([, row]) => row.profileId === localProfileId)![1].name).toBe('Мой профиль');
    const ops = await readEntries<OutboxOp>(store, 'outbox');
    expect(ops.find(([, op]) => op.opId === heldOpId)![1].hold).toBe('reconciliation');
    expect(await store.getPendingReconciliation()).toEqual(replacement);
  });

  it('a second resolve after a successful one -> RECONCILIATION_NOT_PENDING (pending consumed)', async () => {
    const { store } = await seedMatrix();
    resolved(
      await resolveReconciliation(store, {
        kind: 'map',
        serverProfileId: SRV_ID,
        targetFamilyVisible: true,
      }),
    );
    await expectCode(
      resolveReconciliation(store, {
        kind: 'map',
        serverProfileId: SRV_ID,
        targetFamilyVisible: true,
      }),
      'RECONCILIATION_NOT_PENDING',
    );
  });

  it('malformed composite entityKey -> transaction aborted as a whole, nothing moved, pending intact', async () => {
    const { store, pending } = await seedMatrix();
    // A corrupt op: composite entity but an entityKey that is not JSON. The
    // mapping must abort AS A WHOLE (no partial re-key of records/ops/meta),
    // not commit half the decision.
    await store.enqueue({
      entity: 'progress',
      entityKey: 'NOT-JSON',
      fields: progressRow(LOCAL_ID, 42),
    });

    let thrown: unknown;
    try {
      await resolveReconciliation(store, {
        kind: 'map',
        serverProfileId: SRV_ID,
        targetFamilyVisible: true,
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(SyntaxError);

    // Nothing moved: records still under the local key, ops untouched,
    // pending intact, meta pointers unchanged.
    expect(await store.getPendingReconciliation()).toEqual(pending);
    const progress = await readEntries<Progress>(store, 'progress');
    expect(progress[0]![0]).toEqual([LOCAL_ID, 'movie', 550, 0, 0]);
    expect(await getActiveProfileId(store)).toBe(LOCAL_ID);
    const ops = await readEntries<OutboxOp>(store, 'outbox');
    expect(ops.find(([, op]) => op.opId === 'op-2')?.[1].entityKey).toBe(
      compositeKey([LOCAL_ID, 'movie', 550, 0, 0]),
    );
    expect(ops.some(([, op]) => op.entityKey === 'NOT-JSON')).toBe(true);
    const profiles = await readEntries<Profile>(store, 'profiles');
    expect(profiles.map(([, row]) => row.profileId).sort()).toEqual([LOCAL_ID, SRV_ID]);
  });

  it('target tombstoned between the decision and the resolve -> PROFILE_NOT_FOUND, nothing moved', async () => {
    const { store, pending } = await seedMatrix();
    // The target is tombstoned (a pull applied the deletion) after the user
    // queued the decision but before the resolve ran; the in-transaction
    // re-read is the second line of defense for the same race.
    await putRow(store, 'profiles', { ...serverProfileRow(), deleted: true });

    await expectCode(
      resolveReconciliation(store, {
        kind: 'map',
        serverProfileId: SRV_ID,
        targetFamilyVisible: true,
      }),
      'PROFILE_NOT_FOUND',
    );

    expect(await store.getPendingReconciliation()).toEqual(pending);
    const progress = await readEntries<Progress>(store, 'progress');
    expect(progress[0]![0]).toEqual([LOCAL_ID, 'movie', 550, 0, 0]);
    expect(await getActiveProfileId(store)).toBe(LOCAL_ID);
  });

  it('target familyVisible changed since the confirmation -> confirmation-required; fresh confirmation resolves', async () => {
    const { store, pending } = await seedMatrix();
    // The user confirmed while the target was familyVisible: true; meanwhile
    // the target flipped to false (another device / a pull).
    await putRow(store, 'profiles', { ...serverProfileRow(), familyVisible: false });

    const result = await resolveReconciliation(store, {
      kind: 'map',
      serverProfileId: SRV_ID,
      targetFamilyVisible: true, // what the user SAW at confirmation time
    });
    expect(result.status).toBe('confirmation-required');
    expect(result.kind).toBe('map');
    if (result.status === 'confirmation-required') {
      expect(result.targetProfileId).toBe(SRV_ID);
      expect(result.targetFamilyVisible).toBe(false); // the LIVE value
    }

    // Nothing moved; the pending decision is IN PLACE for a fresh confirm.
    expect(await store.getPendingReconciliation()).toEqual(pending);
    const progress = await readEntries<Progress>(store, 'progress');
    expect(progress[0]![0]).toEqual([LOCAL_ID, 'movie', 550, 0, 0]);
    expect(await getActiveProfileId(store)).toBe(LOCAL_ID);

    // The user re-confirms with the LIVE visibility: the mapping resolves.
    const ok = resolved(
      await resolveReconciliation(store, {
        kind: 'map',
        serverProfileId: SRV_ID,
        targetFamilyVisible: false,
      }),
    );
    expect(ok.effectiveProfileId).toBe(SRV_ID);
  });

  it('k0S: map with a tombstoned SOURCE -> PROFILE_NOT_FOUND, deletion op survives, nothing moved', async () => {
    const { store, pending } = await seedMatrix();
    // deleteProfile commits a tombstone + a deletion op WITHOUT clearing the
    // pending record, so the deletion may land between the decision and the
    // write tx. Step 3 of the mapping drops EVERY profile op under the local
    // UUID - without the in-tx source re-read it would silently consume the
    // deletion op and re-key activity from a deleted source.
    await store.enqueue({
      entity: 'profile',
      entityKey: LOCAL_ID,
      fields: { ...localProfileRow(), deleted: true },
      deleted: true,
    });
    await putRow(store, 'profiles', { ...localProfileRow(), deleted: true });

    await expectCode(
      resolveReconciliation(store, {
        kind: 'map',
        serverProfileId: SRV_ID,
        targetFamilyVisible: true,
      }),
      'PROFILE_NOT_FOUND',
    );

    // The pending record survives for the deletion flow; the deletion op is
    // still queued; nothing moved.
    expect(await store.getPendingReconciliation()).toEqual(pending);
    const ops = await readEntries<OutboxOp>(store, 'outbox');
    expect(ops.some(([, op]) => op.entityKey === LOCAL_ID && op.deleted === true)).toBe(true);
    const progress = await readEntries<Progress>(store, 'progress');
    expect(progress[0]![0]).toEqual([LOCAL_ID, 'movie', 550, 0, 0]);
    expect(await getActiveProfileId(store)).toBe(LOCAL_ID);
  });

  it('k0S: rename with the source tombstoned MID-FLIGHT -> PROFILE_NOT_FOUND, no resurrection, deletion op survives', async () => {
    const { store, localProfileId, heldOpId } = await seedRename();
    // deleteProfile's deletion op is queued first...
    await store.enqueue({
      entity: 'profile',
      entityKey: localProfileId,
      fields: {
        profileId: localProfileId,
        kind: 'adult',
        name: 'Мой профиль',
        familyVisible: true,
        deleted: true,
        createdAt: 1,
      },
      deleted: true,
    });

    // ...and its tombstone commits while the decision is in flight (between
    // the pre-tx read and the write tx). Renaming from the pre-tx snapshot
    // would resurrect the deleted row AND silently drop the deletion op.
    const inflight = resolveReconciliation(store, { kind: 'rename', newName: 'Новое имя' });
    inflight.catch(() => undefined); // attach early: no unhandled-rejection window
    await putRow(store, 'profiles', {
      profileId: localProfileId,
      kind: 'adult',
      name: 'Мой профиль',
      familyVisible: true,
      deleted: true,
      createdAt: 1,
    });
    await expectCode(inflight, 'PROFILE_NOT_FOUND');

    // The row is NOT resurrected; the deletion op survives for the server;
    // the held creation op and the pending record stay in place.
    const rows = await readEntries<Profile>(store, 'profiles');
    const row = rows.find(([, r]) => r.profileId === localProfileId)![1];
    expect(row.deleted).toBe(true);
    expect(row.name).toBe('Мой профиль');
    const ops = await readEntries<OutboxOp>(store, 'outbox');
    expect(ops.some(([, op]) => op.entityKey === localProfileId && op.deleted === true)).toBe(true);
    expect(ops.find(([, op]) => op.opId === heldOpId)?.[1].hold).toBe('reconciliation');
    expect(await store.getPendingReconciliation()).toEqual({
      opId: heldOpId,
      localProfileId,
      localName: 'Мой профиль',
      rejectedAt: 1000,
    });
  });

  it('k0h: map with a SERVER-CONFIRMED source -> RECONCILIATION_SUPERSEDED, nothing moved', async () => {
    const { store, pending } = await seedMatrix();
    // A successful sibling write created the local UUID server-side and its
    // epoch arrived (a pull delivered it) AFTER the creation was rejected:
    // the creation-only mapping is now invalid - it would delete the local
    // row of a profile that is live server-side.
    await putRow(store, 'profiles', { ...localProfileRow(), dataEpoch: 'E-LOCAL' });

    await expectCode(
      resolveReconciliation(store, {
        kind: 'map',
        serverProfileId: SRV_ID,
        targetFamilyVisible: true,
      }),
      'RECONCILIATION_SUPERSEDED',
    );

    // The pending record stays in place for a corrected resolution; nothing
    // moved.
    expect(await store.getPendingReconciliation()).toEqual(pending);
    const progress = await readEntries<Progress>(store, 'progress');
    expect(progress[0]![0]).toEqual([LOCAL_ID, 'movie', 550, 0, 0]);
    expect(await getActiveProfileId(store)).toBe(LOCAL_ID);
  });

  it('k0h: RENAME of a confirmed source stays the normal update flow -> resolves (not superseded)', async () => {
    const { store, localProfileId } = await seedRename();
    // The local default profile is server-confirmed (its epoch arrived).
    await putRow(store, 'profiles', {
      profileId: localProfileId,
      kind: 'adult',
      name: 'Мой профиль',
      familyVisible: true,
      dataEpoch: 'E-1',
      createdAt: 1,
    });

    const result = resolved(
      await resolveReconciliation(store, { kind: 'rename', newName: 'Новое имя' }),
    );

    // Renaming a confirmed profile is NOT the creation-only mapping: it keeps
    // the normal update flow (rejecting it would strand the pending record).
    expect(result.kind).toBe('rename');
    expect(result.effectiveProfileId).toBe(localProfileId);
    const rows = await readEntries<Profile>(store, 'profiles');
    expect(rows.find(([, r]) => r.profileId === localProfileId)![1].name).toBe('Новое имя');
  });
});
