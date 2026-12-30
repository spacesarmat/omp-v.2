/**
 * Task 3.5: profiles/torrents two-device conflict simulations (plan 3).
 *
 * Spec authority: docs/knowledge/06-Backend/User Data and Sync.md
 * (правила 7, 11-16, «Дубликаты торрентов», контракт /v1/sync/*).
 *
 * Two independent device storages, one account, one in-memory server
 * (SyncServerSim). The simulations cover the task-3.5 brief items:
 * profile lifecycle/LWW, profile-delete cascade (progress/history purge +
 * cascade tombstones), family read-only, familyVisible sync with local
 * aggregates, same-infohash torrent merge, preferred-by-seq demotion,
 * TORRENT_METADATA_MISMATCH, device-local source refs, delete/revive by
 * later seq, STALE_REVIVAL rejection, exact-duplicate link idempotence.
 */

import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  familyContinueWatching,
  familyHistory,
  familyWatchlist,
} from '../family.js';
import { UserDataError } from '../errors.js';
import {
  createProfile,
  deleteProfile,
  getActiveProfileId,
  listProfiles,
  renameProfile,
  setActiveProfile,
  setFamilyVisible,
} from '../profiles.js';
import { UserDataStore } from '../store.js';
import { removeTorrent, resolveTorrentMetadataConflict, upsertTorrent } from '../torrents.js';
import {
  compositeKey,
  FAMILY_PROFILE_ID,
  type HistoryEvent,
  type OutboxOp,
  type Progress,
  type SyncApi,
  type Torrent,
  type TorrentMediaLink,
  type WatchlistItem,
} from '../types.js';
import { pullPending } from './pull.js';
import { pushPending } from './pushQueue.js';
import { SyncServerSim } from './simServer.testutil.js';

interface SimDevice {
  store: UserDataStore;
  api: SyncApi;
  deviceId: string;
}

const HEX_A = 'a'.repeat(40);
const HEX_B = 'b'.repeat(40);

const MOVIE = { mediaType: 'movie' as const, tmdbId: 550, season: 0, episode: 0 };
const SERIES = { mediaType: 'tv' as const, tmdbId: 1399, season: 1, episode: 1 };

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

function historyRow(profileId: string, eventId: string): HistoryEvent {
  return {
    eventId,
    profileId,
    mediaType: 'movie',
    tmdbId: 550,
    season: 0,
    episode: 0,
    positionMs: 1_000_000,
    durationMs: 7_200_000,
    completed: false,
    startedAt: 100,
    deviceId: 'dev-test',
  };
}

function linkKeyFor(infohash: string, media: typeof MOVIE): string {
  return compositeKey([infohash, media.mediaType, media.tmdbId, media.season, media.episode]);
}

/** Asserts a promise rejects with a UserDataError carrying `code`. */
async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(UserDataError);
    expect((err as UserDataError).code).toBe(code);
    return;
  }
  throw new Error(`expected rejection with code ${code}`);
}

describe('profiles/torrents two-device sync simulations (task 3.5)', () => {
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
    deviceA = await createDevice(new IDBFactory(), 'dev-a', 'op-a');
    deviceB = await createDevice(new IDBFactory(), 'dev-b', 'op-b');
  });

  function pushA(): ReturnType<typeof pushPending> {
    return pushPending({ store: deviceA.store, api: deviceA.api, deviceId: deviceA.deviceId, now: nowFn });
  }
  function pushB(): ReturnType<typeof pushPending> {
    return pushPending({ store: deviceB.store, api: deviceB.api, deviceId: deviceB.deviceId, now: nowFn });
  }

  // ---- 1. profile lifecycle + LWW rename ----

  it('profile create/rename syncs; concurrent renames converge on the later seq (LWW)', async () => {
    const profile = await createProfile(deviceA.store, { kind: 'adult', name: 'Kids' });
    expect((await pushA()).applied).toHaveLength(1);

    await pullPending(deviceB.api, deviceB.store);
    expect((await listProfiles(deviceB.store)).map((p) => p.profileId)).toContain(profile.profileId);

    // A renames first, then B renames differently (B has not pulled A's rename).
    await renameProfile(deviceA.store, profile.profileId, 'Kids A');
    expect((await pushA()).applied).toHaveLength(1);
    await renameProfile(deviceB.store, profile.profileId, 'Kids B');
    expect((await pushB()).applied).toHaveLength(1);

    await pullPending(deviceA.api, deviceA.store);
    await pullPending(deviceB.api, deviceB.store);
    const onA = (await listProfiles(deviceA.store)).find((p) => p.profileId === profile.profileId);
    const onB = (await listProfiles(deviceB.store)).find((p) => p.profileId === profile.profileId);
    expect(onA?.name).toBe('Kids B');
    expect(onB?.name).toBe('Kids B');
  });

  // ---- 2. profile delete cascade ----

  it('profile delete cascades: server purges progress/history and tombstones watchlist; B wipes local data', async () => {
    const profile = await createProfile(deviceA.store, { kind: 'adult', name: 'Cascade' });
    await pushA();
    await pullPending(deviceB.api, deviceB.store);

    // B uses the profile: progress + history + watchlist (synced via ops).
    await deviceB.store.putProgress(progressRow(profile.profileId, 550, 1_000_000, 100));
    await deviceB.store.enqueue({
      entity: 'history',
      entityKey: 'evt-1',
      fields: historyRow(profile.profileId, 'evt-1'),
      profileDataEpoch: 'epoch-1', // history ops are unpushable without the epoch
    });
    await deviceB.store.enqueue({
      entity: 'watchlist',
      entityKey: watchlistKey(profile.profileId, 550),
      fields: watchlistRow(profile.profileId, 550, 10),
    });
    await setActiveProfile(deviceB.store, profile.profileId);
    expect((await pushB()).applied).toHaveLength(3);

    // A deletes the profile -> the server cascade fires.
    await deleteProfile(deviceA.store, profile.profileId);
    expect((await pushA()).applied).toHaveLength(1);

    // Server: progress/history logs are PURGED (no tombstones - privacy);
    // the watchlist row gets a cascade tombstone.
    expect(server.revisionCount('progress', progressKeyFor(profile.profileId, 550))).toBe(0);
    expect(server.revisionCount('history', 'evt-1')).toBe(0);
    expect(server.revisionCount('watchlist', watchlistKey(profile.profileId, 550))).toBe(2);

    // B pulls: local progress/history physically gone, watchlist tombstoned,
    // active profile cleared, profile gone from the list.
    await pullPending(deviceB.api, deviceB.store);
    expect(await readAll<Progress>(deviceB.store, 'progress')).toHaveLength(0);
    expect(await readAll<HistoryEvent>(deviceB.store, 'history')).toHaveLength(0);
    const wl = await readAll<WatchlistItem & { cascadeDeletedBy?: string }>(deviceB.store, 'watchlist');
    expect(wl).toHaveLength(1);
    expect(wl[0]!.deleted).toBe(true);
    expect(wl[0]!.cascadeDeletedBy).toBe(profile.profileId);
    expect(await getActiveProfileId(deviceB.store)).toBeUndefined();
    expect(await listProfiles(deviceB.store)).toHaveLength(0);
  });

  // ---- 3. family read-only ----

  it('family profile is read-only: client guards throw and the server rejects family ops', async () => {
    const familyFields = {
      profileId: FAMILY_PROFILE_ID,
      kind: 'adult',
      name: 'Family',
      familyVisible: true,
      deleted: false,
      createdAt: 1,
    };

    // Client guards: every write surface rejects the family profile.
    await expectCode(
      deviceB.store.enqueue({ entity: 'profile', entityKey: FAMILY_PROFILE_ID, fields: familyFields }),
      'PROFILE_FAMILY_READONLY',
    );
    await expectCode(renameProfile(deviceB.store, FAMILY_PROFILE_ID, 'X'), 'PROFILE_FAMILY_READONLY');
    await expectCode(deleteProfile(deviceB.store, FAMILY_PROFILE_ID), 'PROFILE_FAMILY_READONLY');
    await expectCode(setFamilyVisible(deviceB.store, FAMILY_PROFILE_ID, false), 'PROFILE_FAMILY_READONLY');
    await expectCode(setActiveProfile(deviceB.store, FAMILY_PROFILE_ID), 'PROFILE_FAMILY_READONLY');

    // Server: a family profile op pushed directly is rejected.
    const resp = await server.push({
      deviceId: 'dev-x',
      cursor: 0,
      generation: 0,
      ops: [
        { opId: 'fam-1', entity: 'profile', entityKey: FAMILY_PROFILE_ID, fields: familyFields },
      ],
    });
    expect(resp.results[0]!.status).toBe('rejected');
    expect(resp.results[0]!.code).toBe('PROFILE_FAMILY_READONLY');
    // Nothing was committed for the family profile.
    expect(server.totalRevisions()).toBe(0);
  });

  // ---- 4. familyVisible syncs, aggregates stay local ----

  it('familyVisible syncs; family aggregations stay device-local and identical', async () => {
    const profile = await createProfile(deviceA.store, { kind: 'adult', name: 'Visible' });
    await pushA();
    await pullPending(deviceB.api, deviceB.store);

    // Identical local data on both devices (raw rows, never synced).
    const p = progressRow(profile.profileId, 550, 1_000_000, 500); // ~14% of runtime
    await putRow(deviceA.store, 'progress', p);
    await putRow(deviceB.store, 'progress', p);
    const h = historyRow(profile.profileId, 'evt-9');
    await putRow(deviceA.store, 'history', h);
    await putRow(deviceB.store, 'history', h);
    const w = watchlistRow(profile.profileId, 550, 10);
    await putRow(deviceA.store, 'watchlist', w);
    await putRow(deviceB.store, 'watchlist', w);

    // Aggregations are identical across devices and never touch the server.
    const pushCallsBefore = server.pushCalls;
    expect(await familyContinueWatching(deviceA.store)).toEqual(
      await familyContinueWatching(deviceB.store),
    );
    expect((await familyHistory(deviceA.store, 0, 50)).events).toEqual(
      (await familyHistory(deviceB.store, 0, 50)).events,
    );
    expect(await familyWatchlist(deviceA.store)).toEqual(await familyWatchlist(deviceB.store));
    expect(server.pushCalls).toBe(pushCallsBefore);
    // The profile data never reached the server log.
    expect(server.revisionCount('progress', progressKeyFor(profile.profileId, 550))).toBe(0);
    expect(server.revisionCount('history', 'evt-9')).toBe(0);

    // A hides the profile -> sync -> both aggregations exclude it.
    await setFamilyVisible(deviceA.store, profile.profileId, false);
    await pushA();
    await pullPending(deviceB.api, deviceB.store);
    expect(await familyContinueWatching(deviceA.store)).toHaveLength(0);
    expect(await familyContinueWatching(deviceB.store)).toHaveLength(0);
    expect(await familyWatchlist(deviceA.store)).toHaveLength(0);
    expect(await familyWatchlist(deviceB.store)).toHaveLength(0);

    // A shows it again -> sync -> both include it again.
    await setFamilyVisible(deviceA.store, profile.profileId, true);
    await pushA();
    await pullPending(deviceB.api, deviceB.store);
    expect(await familyContinueWatching(deviceA.store)).toHaveLength(1);
    expect(await familyContinueWatching(deviceB.store)).toHaveLength(1);
    expect(await familyWatchlist(deviceA.store)).toHaveLength(1);
    expect(await familyWatchlist(deviceB.store)).toHaveLength(1);
  });

  // ---- 5. same-infohash offline merge ----

  it('same infohash added offline on both devices merges into ONE server record; both links land on both devices', async () => {
    const input = {
      infohash: HEX_A,
      title: 'Big Buck Bunny',
      sizeBytes: 1_000,
      category: 'cartoon',
      year: 2008,
    };
    await upsertTorrent(deviceA.store, { ...input, media: MOVIE });
    await upsertTorrent(deviceB.store, { ...input, media: SERIES });

    // A commits torrent + link; B's torrent add is an idempotent merge and
    // its link (different key) is a new revision.
    expect((await pushA()).applied).toHaveLength(2);
    expect((await pushB()).applied).toHaveLength(2);

    // ONE torrent record on the server (spec: дубль не создаётся).
    expect(server.revisionCount('torrent', HEX_A)).toBe(1);

    await pullPending(deviceA.api, deviceA.store);
    await pullPending(deviceB.api, deviceB.store);
    for (const store of [deviceA.store, deviceB.store]) {
      const links = (await readAll<TorrentMediaLink>(store, 'torrentMediaLinks')).filter(
        (l) => l.deleted !== true,
      );
      expect(links).toHaveLength(2);
      // Both links present on both devices (movie 550 + series 1399).
      expect(links.map((l) => l.tmdbId).sort((x, y) => x - y)).toEqual([550, 1399]);
    }
  });

  // ---- 6. different infohash + preferred-by-seq ----

  it('two torrents for one media: the later preferred commit demotes the earlier by seq', async () => {
    await upsertTorrent(deviceA.store, {
      infohash: HEX_A,
      title: 'Version A',
      sizeBytes: 1_000,
      media: MOVIE,
      preferred: true,
    });
    await upsertTorrent(deviceB.store, {
      infohash: HEX_B,
      title: 'Version B',
      sizeBytes: 1_100,
      media: MOVIE,
      preferred: true,
    });

    // B's link commit (preferred=true, later seq) demotes A's link on the server.
    expect((await pushA()).applied).toHaveLength(2);
    expect((await pushB()).applied).toHaveLength(2);

    await pullPending(deviceA.api, deviceA.store);
    await pullPending(deviceB.api, deviceB.store);

    for (const store of [deviceA.store, deviceB.store]) {
      const links = (await readAll<TorrentMediaLink>(store, 'torrentMediaLinks')).filter(
        (l) => l.deleted !== true,
      );
      expect(links).toHaveLength(2);
      const preferred = links.filter((l) => l.preferred);
      expect(preferred).toHaveLength(1);
      expect(preferred[0]!.infohash).toBe(HEX_B);
      expect(links.find((l) => l.infohash === HEX_A)!.preferred).toBe(false);
    }
    // Server: A's link has an add + a demotion revision; B's link one.
    expect(server.revisionCount('torrentMediaLinks', linkKeyFor(HEX_A, MOVIE))).toBe(2);
    expect(server.revisionCount('torrentMediaLinks', linkKeyFor(HEX_B, MOVIE))).toBe(1);
  });

  // ---- 7. TORRENT_METADATA_MISMATCH ----

  it('different metadata for one infohash: TORRENT_METADATA_MISMATCH conflict; server state wins, record stays singular', async () => {
    await upsertTorrent(deviceA.store, { infohash: HEX_A, title: 'Movie', sizeBytes: 100 });
    expect((await pushA()).applied).toHaveLength(1);

    // B adds the same infohash offline with a different size.
    await upsertTorrent(deviceB.store, { infohash: HEX_A, title: 'Movie', sizeBytes: 200 });
    const pushed = await pushB();
    expect(pushed.conflicts).toHaveLength(1);

    // B applied the server state with the conflict flag AND the diverging
    // (attempted) metadata snapshot for the keepLocal branch (ADR-019
    // amendment).
    const rowB = (await readAll<Torrent>(deviceB.store, 'torrents'))[0]!;
    expect(rowB.sizeBytes).toBe(100);
    expect(rowB.metadataConflict).toBe(true);
    expect(rowB.conflictingMetadata).toEqual({ title: 'Movie', sizeBytes: 200 });
    // Provenance (CodeRabbit Minor, PR #52): the server raised the flag.
    expect(rowB.conflictOrigin).toBe('server');
    // The row is stamped with the winner's seq (the raise revision) so a
    // later revision-bound ack op can bind to it (rule 3; proven
    // end-to-end by the keepLocal test below).
    expect(typeof rowB.seq).toBe('number');

    // The server record was NOT multiplied: the original revision + the
    // flag-raise revision (the real backend bumps the seq in place).
    expect(server.revisionCount('torrent', HEX_A)).toBe(2);

    // A keeps its own value and converges via pull. The flag is a SERVER
    // column now (ADR-019 amendment), so it propagates to every device
    // carrying the row - account-level pending-conflict state.
    await pullPending(deviceA.api, deviceA.store);
    const rowA = (await readAll<Torrent>(deviceA.store, 'torrents'))[0]!;
    expect(rowA.sizeBytes).toBe(100);
    expect(rowA.metadataConflict).toBe(true);
    // A delivered flag is server-raised too (A never attempted divergence).
    expect(rowA.conflictOrigin).toBe('server');

    // B's conflict marker survives a later pull: B's pending confirmation
    // (proven by the conflictingMetadata snapshot) must not be cleared by
    // delivered revisions (CodeRabbit Minor, PR #41; the delivered raise
    // revision carries flag=true as well).
    await pullPending(deviceB.api, deviceB.store);
    const rowBAfterPull = (await readAll<Torrent>(deviceB.store, 'torrents'))[0]!;
    expect(rowBAfterPull.metadataConflict).toBe(true);
    expect(rowBAfterPull.sizeBytes).toBe(100);
    expect(rowBAfterPull.conflictingMetadata).toEqual({ title: 'Movie', sizeBytes: 200 });
    expect(rowBAfterPull.conflictOrigin).toBe('server');
  });

  it('conflict resolution keepLocal: the diverging metadata wins, the ack op clears the flag on both devices', async () => {
    await upsertTorrent(deviceA.store, { infohash: HEX_A, title: 'Movie', sizeBytes: 100 });
    expect((await pushA()).applied).toHaveLength(1);

    // B diverges offline -> the server raises the conflict (flag revision).
    await upsertTorrent(deviceB.store, { infohash: HEX_A, title: 'Movie', sizeBytes: 200 });
    expect((await pushB()).conflicts).toHaveLength(1);
    const rowB = (await readAll<Torrent>(deviceB.store, 'torrents'))[0]!;

    // B confirms keepLocal: the diverging metadata is written back
    // optimistically and an ack op bound to the observed (raised) seq is
    // queued (ADR-019 amendment).
    const resolved = await resolveTorrentMetadataConflict(deviceB.store, HEX_A, 'keepLocal');
    expect(resolved.sizeBytes).toBe(200);
    expect(resolved.metadataConflict).toBe(false);
    expect(resolved.conflictingMetadata).toBeUndefined();
    // The confirmation is resolved: the provenance goes with the flag, and
    // the ack op carries neither (CodeRabbit Minor, PR #52).
    expect(resolved.conflictOrigin).toBeUndefined();
    const ackOp = (await readAll<OutboxOp>(deviceB.store, 'outbox')).find(
      (o) => o.entity === 'torrent' && o.fields['ackMetadataConflict'] === true,
    )!;
    expect(ackOp.fields['ackMetadataConflict']).toBe(true);
    expect(ackOp.fields['conflictOrigin']).toBeUndefined();
    expect(ackOp.baseSeq).toBe(rowB.seq);

    // The ack applies as a fresh revision (confirmed metadata, flag cleared).
    const acked = await pushB();
    expect(acked.conflicts).toHaveLength(0);
    expect(acked.applied).toHaveLength(1);
    expect(server.revisionCount('torrent', HEX_A)).toBe(3);

    // A converges via pull: the confirmed metadata, no flag, no snapshot.
    await pullPending(deviceA.api, deviceA.store);
    const rowA = (await readAll<Torrent>(deviceA.store, 'torrents'))[0]!;
    expect(rowA.sizeBytes).toBe(200);
    expect(rowA.metadataConflict).toBe(false);
    expect(rowA.conflictingMetadata).toBeUndefined();
    expect(rowA.conflictOrigin).toBeUndefined();
  });

  it('conflict resolution acceptServer: the server metadata is kept, the ack op clears the flag', async () => {
    await upsertTorrent(deviceA.store, { infohash: HEX_A, title: 'Movie', sizeBytes: 100 });
    expect((await pushA()).applied).toHaveLength(1);

    await upsertTorrent(deviceB.store, { infohash: HEX_A, title: 'Movie', sizeBytes: 200 });
    expect((await pushB()).conflicts).toHaveLength(1);
    const rowB = (await readAll<Torrent>(deviceB.store, 'torrents'))[0]!;

    // B confirms acceptServer: the (identical) server metadata wins; the
    // ack op clears the flag without touching the metadata.
    const resolved = await resolveTorrentMetadataConflict(deviceB.store, HEX_A, 'acceptServer');
    expect(resolved.sizeBytes).toBe(100);
    expect(resolved.metadataConflict).toBe(false);
    expect(resolved.conflictingMetadata).toBeUndefined();
    const ackOp = (await readAll<OutboxOp>(deviceB.store, 'outbox')).find(
      (o) => o.entity === 'torrent' && o.fields['ackMetadataConflict'] === true,
    )!;
    expect(ackOp.fields['ackMetadataConflict']).toBe(true);
    expect(ackOp.baseSeq).toBe(rowB.seq);

    const acked = await pushB();
    expect(acked.conflicts).toHaveLength(0);
    expect(acked.applied).toHaveLength(1);
    expect(server.revisionCount('torrent', HEX_A)).toBe(3);

    await pullPending(deviceA.api, deviceA.store);
    const rowA = (await readAll<Torrent>(deviceA.store, 'torrents'))[0]!;
    expect(rowA.sizeBytes).toBe(100);
    expect(rowA.metadataConflict).toBe(false);
    expect(rowA.conflictingMetadata).toBeUndefined();
  });

  it('stale keepLocal ack: a concurrent write advancing the seq conflicts the ack; the diverging snapshot is restored so the user can confirm again', async () => {
    await upsertTorrent(deviceA.store, { infohash: HEX_A, title: 'Movie', sizeBytes: 100 });
    expect((await pushA()).applied).toHaveLength(1);

    // B diverges offline -> the server raises the conflict; B confirms
    // keepLocal (snapshot cleared optimistically, ack bound to the raised
    // seq).
    await upsertTorrent(deviceB.store, { infohash: HEX_A, title: 'Movie', sizeBytes: 200 });
    expect((await pushB()).conflicts).toHaveLength(1);
    await resolveTorrentMetadataConflict(deviceB.store, HEX_A, 'keepLocal');

    // A's plain write (same metadata, update intent) advances the seq while
    // B's ack is still queued. The flag is server-owned: the merge must NOT
    // clear it (real backend never writes metadata_conflict on a merge).
    await upsertTorrent(deviceA.store, { infohash: HEX_A, title: 'Movie', sizeBytes: 100 });
    expect((await pushA()).applied).toHaveLength(1);

    // B pushes the ack: stale baseSeq -> rule-3 conflict carrying the
    // winner's seq. The diverging snapshot is restored from the ack op's
    // confirmed metadata because the server row still carries the flag
    // (Greptile P1, PR #52: otherwise a second keepLocal would fail with
    // INVALID_INPUT - the snapshot was already cleared by the resolve call).
    const stale = await pushB();
    expect(stale.conflicts).toHaveLength(1);
    const rowBAfter = (await readAll<Torrent>(deviceB.store, 'torrents'))[0]!;
    expect(rowBAfter.sizeBytes).toBe(100); // the server winner applied
    expect(rowBAfter.metadataConflict).toBe(true);
    expect(rowBAfter.conflictingMetadata).toEqual({ title: 'Movie', sizeBytes: 200 });
    // The restored conflict is server-raised (the server still owns the
    // flag); the re-confirmation binds to the winner's seq (PR #52).
    expect(rowBAfter.conflictOrigin).toBe('server');
    // The consumed ack op leaves the outbox; nothing ack-bound remains.
    expect(
      (await readAll<OutboxOp>(deviceB.store, 'outbox')).filter(
        (o) => o.entity === 'torrent' && o.fields['ackMetadataConflict'] === true,
      ),
    ).toHaveLength(0);

    // The user confirms again: keepLocal re-binds to the winner's seq.
    const resolved = await resolveTorrentMetadataConflict(deviceB.store, HEX_A, 'keepLocal');
    expect(resolved.sizeBytes).toBe(200);
    expect(resolved.metadataConflict).toBe(false);
    expect(resolved.conflictOrigin).toBeUndefined();
    const ackOp2 = (await readAll<OutboxOp>(deviceB.store, 'outbox')).find(
      (o) => o.entity === 'torrent' && o.fields['ackMetadataConflict'] === true,
    )!;
    expect(ackOp2.baseSeq).toBe(rowBAfter.seq);

    // The fresh ack applies: the confirmed metadata wins, flag cleared.
    const acked = await pushB();
    expect(acked.conflicts).toHaveLength(0);
    expect(acked.applied).toHaveLength(1);

    // A converges via pull: the confirmed metadata, no flag, no snapshot.
    await pullPending(deviceA.api, deviceA.store);
    const rowA = (await readAll<Torrent>(deviceA.store, 'torrents'))[0]!;
    expect(rowA.sizeBytes).toBe(200);
    expect(rowA.metadataConflict).toBe(false);
    expect(rowA.conflictingMetadata).toBeUndefined();
  });

  // ---- 8. source refs device-local ----

  it('source refs stay device-local: never synced, never in op fields', async () => {
    await upsertTorrent(deviceA.store, {
      infohash: HEX_A,
      title: 'Sourced',
      sizeBytes: 500,
      source: { sourceId: 'src-1' },
    });

    // The queued torrent op carries no source data.
    const ops = await readAll<OutboxOp>(deviceA.store, 'outbox');
    const torrentOp = ops.find((o) => o.entity === 'torrent');
    expect(torrentOp).toBeDefined();
    expect(torrentOp!.fields['source']).toBeUndefined();
    expect(torrentOp!.fields['sourceId']).toBeUndefined();

    expect((await pushA()).applied).toHaveLength(1);
    await pullPending(deviceB.api, deviceB.store);

    // A keeps its device-local source row; B has none.
    expect(await readAll(deviceA.store, 'torrentSources')).toHaveLength(1);
    expect(await readAll(deviceB.store, 'torrentSources')).toHaveLength(0);
    const rowB = (await readAll<Torrent>(deviceB.store, 'torrents'))[0]!;
    expect((rowB as { sourceId?: string }).sourceId).toBeUndefined();
  });

  // ---- 9. delete/revive by later seq ----

  it('A deletes, B revives after pull: the tombstone lifts by a later seq on every device', async () => {
    await upsertTorrent(deviceA.store, {
      infohash: HEX_A,
      title: 'Revive',
      sizeBytes: 100,
      media: MOVIE,
    });
    await pushA(); // torrent seq 1, link seq 2
    await pullPending(deviceB.api, deviceB.store); // B holds live rows with seqs

    await removeTorrent(deviceA.store, HEX_A);
    await pushA(); // tombstone + link tombstone

    await pullPending(deviceB.api, deviceB.store); // B: rows tombstoned, seq-stamped

    // B revives (its local rows are tombstones with observed seqs).
    await upsertTorrent(deviceB.store, {
      infohash: HEX_A,
      title: 'Revive',
      sizeBytes: 100,
      media: MOVIE,
    });
    expect((await pushB()).applied).toHaveLength(2); // revival + link revival

    await pullPending(deviceA.api, deviceA.store);
    const rowA = (await readAll<Torrent>(deviceA.store, 'torrents'))[0]!;
    expect(rowA.deleted).not.toBe(true);
    const linkA = (await readAll<TorrentMediaLink>(deviceA.store, 'torrentMediaLinks'))[0]!;
    expect(linkA.deleted).not.toBe(true);
    // ONE record the whole time: add, tombstone, revival.
    expect(server.revisionCount('torrent', HEX_A)).toBe(3);
    expect(server.revisionCount('torrentMediaLinks', linkKeyFor(HEX_A, MOVIE))).toBe(3);
  });

  // ---- 10. STALE_REVIVAL ----

  it('revival with a stale baseSeq is rejected STALE_REVIVAL; the newer tombstone stands', async () => {
    // A adds; both devices hold it live.
    await upsertTorrent(deviceA.store, { infohash: HEX_A, title: 'Stale', sizeBytes: 100 });
    await pushA(); // seq 1
    await pullPending(deviceB.api, deviceB.store);

    // A deletes; both pull the tombstone (seq 2).
    await removeTorrent(deviceA.store, HEX_A);
    await pushA(); // seq 2
    await pullPending(deviceA.api, deviceA.store);
    await pullPending(deviceB.api, deviceB.store);

    // B revives (bound to the observed tombstone seq 2) but does NOT push yet.
    await upsertTorrent(deviceB.store, { infohash: HEX_A, title: 'Stale', sizeBytes: 100 });

    // Meanwhile A revives (seq 3) and deletes again (newer tombstone seq 4).
    await upsertTorrent(deviceA.store, { infohash: HEX_A, title: 'Stale', sizeBytes: 100 });
    await pushA(); // revival seq 3
    await pullPending(deviceA.api, deviceA.store); // A's row live again
    await removeTorrent(deviceA.store, HEX_A);
    await pushA(); // newer tombstone seq 4

    // B finally pushes: its revival is bound to seq 2, the server says seq 4.
    const pushed = await pushB();
    expect(pushed.rejected.map((r) => r.code)).toContain('STALE_REVIVAL');

    // B pulls: the newer tombstone wins; both devices converge on deleted.
    await pullPending(deviceB.api, deviceB.store);
    expect((await readAll<Torrent>(deviceB.store, 'torrents'))[0]!.deleted).toBe(true);
    expect((await readAll<Torrent>(deviceA.store, 'torrents'))[0]!.deleted).toBe(true);
  });

  // ---- 11. exact-duplicate link idempotence ----

  it('exact-duplicate link add is idempotent; changed synced fields update via LWW', async () => {
    await upsertTorrent(deviceA.store, {
      infohash: HEX_A,
      title: 'Dup',
      sizeBytes: 100,
      media: MOVIE,
      fileIndex: 2,
      preferred: true,
    });
    await pushA(); // torrent + link (seq 1, 2)

    // B pushes an identical link add (same synced fields, different opId).
    await deviceB.store.enqueue({
      entity: 'torrentMediaLinks',
      entityKey: linkKeyFor(HEX_A, MOVIE),
      fields: {
        infohash: HEX_A,
        mediaType: 'movie',
        tmdbId: 550,
        season: 0,
        episode: 0,
        fileIndex: 2,
        preferred: true,
        addedAt: 999,
        deleted: false,
      },
      intent: 'add',
    });
    expect((await pushB()).applied).toHaveLength(1);
    expect(server.revisionCount('torrentMediaLinks', linkKeyFor(HEX_A, MOVIE))).toBe(1);

    // Changed synced fields (preferred) on a non-stale add -> update (LWW,
    // spec rule 7): a new revision is committed and wins on pull.
    await deviceB.store.enqueue({
      entity: 'torrentMediaLinks',
      entityKey: linkKeyFor(HEX_A, MOVIE),
      fields: {
        infohash: HEX_A,
        mediaType: 'movie',
        tmdbId: 550,
        season: 0,
        episode: 0,
        fileIndex: 2,
        preferred: false,
        addedAt: 999,
        deleted: false,
      },
      intent: 'add',
    });
    expect((await pushB()).applied).toHaveLength(1);
    expect(server.revisionCount('torrentMediaLinks', linkKeyFor(HEX_A, MOVIE))).toBe(2);
    await pullPending(deviceB.api, deviceB.store);
    const row = (await readAll<TorrentMediaLink>(deviceB.store, 'torrentMediaLinks'))[0]!;
    expect(row.preferred).toBe(false);
  });
});