import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it } from 'vitest';
import { UserDataStore } from './store.js';
import { FAMILY_PROFILE_ID } from './types.js';
import {
  createProfile,
  deleteProfile,
  ensureFirstProfile,
  getActiveProfileId,
  listProfiles,
  migrateLegacyRecords,
  renameProfile,
  setActiveProfile,
  setFamilyVisible,
} from './profiles.js';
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
};

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('aborted'));
    tx.onerror = () => reject(tx.error ?? new Error('error'));
  });
}

async function readAll<T>(store: UserDataStore, name: string): Promise<T[]> {
  const tx = store.database.db.transaction(name, 'readonly');
  const rows = await new Promise<T[]>((resolve, reject) => {
    const req = tx.objectStore(name).getAll();
    req.onsuccess = () => resolve(req.result as T[]);
    req.onerror = () => reject(req.error);
  });
  await txDone(tx);
  return rows;
}

async function putRaw(store: UserDataStore, name: string, record: unknown): Promise<void> {
  const tx = store.database.db.transaction(name, 'readwrite');
  tx.objectStore(name).put(record);
  await txDone(tx);
}

interface ProfileRow {
  profileId: string;
  kind: 'adult' | 'kids';
  name: string;
  familyVisible: boolean;
  deleted?: boolean;
  createdAt: number;
}

describe('profiles (task 2.5: profiles and family screen)', () => {
  let factory: IDBFactory;
  let store: UserDataStore;

  beforeEach(async () => {
    factory = new IDBFactory();
    store = new UserDataStore({ factory });
    await store.init('acc1');
  });

  it('first open creates "Мой профиль" (adult) and points activeProfileId at it; re-open does not duplicate', async () => {
    const first = await ensureFirstProfile(store);
    expect(first.kind).toBe('adult');
    expect(first.name).toBe('Мой профиль');
    expect(first.familyVisible).toBe(true);
    expect(await getActiveProfileId(store)).toBe(first.profileId);
    expect(await readAll(store, 'profiles')).toHaveLength(1);

    // Re-open (simulated by a second store on the same factory/account).
    const again = new UserDataStore({ factory });
    await again.init('acc1');
    const same = await ensureFirstProfile(again);
    expect(same.profileId).toBe(first.profileId);
    expect(await readAll(store, 'profiles')).toHaveLength(1);
  });

  // ADR-030 D2.3 (Greptile/CodeRabbit P1/Major, PR #55): the default marker
  // is written in the SAME tx as the first profile and its creation op.
  it('profile ops use the store-injected id sources, not global crypto', async () => {
    let opSeq = 0;
    let entitySeq = 0;
    const injected = new UserDataStore({
      factory,
      randomId: () => `op-${String(++opSeq)}`,
      uuidProvider: () => `entity-${String(++entitySeq)}`,
    });
    await injected.init('acc-injected');
    const profile = await ensureFirstProfile(injected);
    expect(profile.profileId).toBe('entity-1');
    const created = await readAll<OutboxOp>(injected, 'outbox');
    expect(created[0]?.opId).toBe('op-1');
    await renameProfile(injected, profile.profileId, 'Renamed');
    const renamed = await readAll<OutboxOp>(injected, 'outbox');
    expect(renamed.map((op) => op.opId)).toEqual(['op-1', 'op-2']);
  });

  it('stamps the default marker together with the first-profile creation', async () => {
    const first = await ensureFirstProfile(store);
    expect(await store.getDefaultProfileId()).toBe(first.profileId);
  });

  it('a replacement first profile overwrites the stale default marker of a deleted sole profile', async () => {
    const first = await ensureFirstProfile(store);
    await deleteProfile(store, first.profileId);
    // The marker still points at the tombstone (device-local meta survives).
    expect(await store.getDefaultProfileId()).toBe(first.profileId);

    const replacement = await ensureFirstProfile(store);
    expect(replacement.profileId).not.toBe(first.profileId);
    // The creation tx overwrote the stale marker: a PROFILE_NAME_TAKEN
    // reconciliation now finds the live default instead of dropping the op.
    expect(await store.getDefaultProfileId()).toBe(replacement.profileId);
  });

  it('ensureFirstProfile self-heals an undefined marker but never overwrites a marker pointing at another profile', async () => {
    // Pre-meta-key installation: a live profile row without the marker.
    const legacyStore = new UserDataStore({ factory });
    await legacyStore.init('acc1');
    await putRaw(legacyStore, 'profiles', {
      profileId: 'legacy-p1',
      kind: 'adult',
      name: 'Мой профиль',
      familyVisible: true,
      deleted: false,
      createdAt: 1,
    });
    expect(await legacyStore.getDefaultProfileId()).toBeUndefined();
    const healed = await ensureFirstProfile(legacyStore);
    expect(healed.profileId).toBe('legacy-p1');
    expect(await legacyStore.getDefaultProfileId()).toBe('legacy-p1');

    // A marker pointing at ANOTHER live profile is never overwritten.
    const other = await createProfile(legacyStore, { kind: 'kids', name: 'Kids' });
    await legacyStore.setDefaultProfileId(other.profileId);
    const again = await ensureFirstProfile(legacyStore);
    expect(again.profileId).toBe('legacy-p1');
    expect(await legacyStore.getDefaultProfileId()).toBe(other.profileId);
  });

  it('creates adult/kids profiles with trimmed 1-40 char names; defaults familyVisible true (adult) / false (kids)', async () => {
    const first = await ensureFirstProfile(store);
    const adult = await createProfile(store, { kind: 'adult', name: '  Взрослый  ' });
    const kids = await createProfile(store, { kind: 'kids', name: 'Дети' });
    expect(adult.name).toBe('Взрослый'); // trimmed
    expect(adult.familyVisible).toBe(true);
    expect(kids.familyVisible).toBe(false);

    await expect(createProfile(store, { kind: 'adult', name: '' })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(createProfile(store, { kind: 'adult', name: '   ' })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(createProfile(store, { kind: 'adult', name: 'x'.repeat(41) })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(first.kind).toBe('adult');
  });

  it('rejects case-insensitive duplicate names', async () => {
    await ensureFirstProfile(store); // "Мой профиль"
    await createProfile(store, { kind: 'adult', name: 'Andy' });
    await expect(createProfile(store, { kind: 'kids', name: 'andy' })).rejects.toMatchObject({ code: 'PROFILE_NAME_TAKEN' });
    await expect(createProfile(store, { kind: 'adult', name: ' ANDY ' })).rejects.toMatchObject({ code: 'PROFILE_NAME_TAKEN' });
    await expect(createProfile(store, { kind: 'adult', name: 'МОЙ ПРОФИЛЬ' })).rejects.toMatchObject({ code: 'PROFILE_NAME_TAKEN' });
  });

  it('enforces the 8 personal profile limit', async () => {
    await ensureFirstProfile(store); // 1
    for (let n = 2; n <= 8; n += 1) {
      await createProfile(store, { kind: 'adult', name: `P${String(n)}` });
    }
    expect(await listProfiles(store)).toHaveLength(8);
    await expect(createProfile(store, { kind: 'kids', name: 'Ninth' })).rejects.toMatchObject({ code: 'PROFILE_LIMIT_REACHED' });
  });

  it('family screen cannot be deleted, renamed, made active, or written to', async () => {
    await ensureFirstProfile(store);
    await expect(deleteProfile(store, FAMILY_PROFILE_ID)).rejects.toMatchObject({ code: 'PROFILE_FAMILY_READONLY' });
    await expect(renameProfile(store, FAMILY_PROFILE_ID, 'new')).rejects.toMatchObject({ code: 'PROFILE_FAMILY_READONLY' });
    await expect(setFamilyVisible(store, FAMILY_PROFILE_ID, true)).rejects.toMatchObject({ code: 'PROFILE_FAMILY_READONLY' });
    await expect(setActiveProfile(store, FAMILY_PROFILE_ID)).rejects.toMatchObject({ code: 'PROFILE_FAMILY_READONLY' });
    await expect(
      store.putProgress({ ...PROGRESS, profileId: FAMILY_PROFILE_ID }),
    ).rejects.toMatchObject({ code: 'PROFILE_FAMILY_READONLY' });
    await expect(
      store.addHistory({
        eventId: 'ev-fam',
        profileId: FAMILY_PROFILE_ID,
        mediaType: 'movie',
        tmdbId: 550,
        season: 0,
        episode: 0,
        positionMs: 0,
        durationMs: 0,
        completed: false,
        startedAt: 1,
        deviceId: 'dev-1',
      }),
    ).rejects.toMatchObject({ code: 'PROFILE_FAMILY_READONLY' });
    await expect(
      store.enqueue({
        entity: 'watchlist',
        entityKey: 'w1',
        fields: {
          profileId: FAMILY_PROFILE_ID,
          mediaType: 'movie',
          tmdbId: 550,
          addedAt: 1,
          status: 'added',
          updatedAt: 1,
        },
      }),
    ).rejects.toMatchObject({ code: 'PROFILE_FAMILY_READONLY' });
  });

  it('deleting a personal profile tombstones the profile and all its data', async () => {
    const p = await ensureFirstProfile(store);
    await store.putProgress({ ...PROGRESS, profileId: p.profileId });
    await store.addHistory({
      eventId: 'ev-1',
      profileId: p.profileId,
      mediaType: 'movie',
      tmdbId: 550,
      season: 0,
      episode: 0,
      positionMs: 1000,
      durationMs: 100000,
      completed: false,
      startedAt: 1733800000000,
      deviceId: 'dev-1',
    });
    await putRaw(store, 'watchlist', {
      profileId: p.profileId,
      mediaType: 'movie',
      tmdbId: 550,
      addedAt: 1,
      status: 'added',
      updatedAt: 1,
    });
    await putRaw(store, 'lists', { listId: 'l-1', profileId: p.profileId, name: 'L', createdAt: 1 });
    await putRaw(store, 'listItems', { listId: 'l-1', mediaType: 'movie', tmdbId: 550, addedAt: 1 });

    await deleteProfile(store, p.profileId);

    const profiles = await readAll<ProfileRow>(store, 'profiles');
    expect(profiles).toHaveLength(1);
    expect(profiles[0]?.deleted).toBe(true); // tombstone, not removal
    const progress = await readAll<Progress & { deleted?: boolean }>(store, 'progress');
    expect(progress[0]?.deleted).toBe(true);
    const history = await readAll<{ eventId: string; deleted?: boolean }>(store, 'history');
    expect(history[0]?.deleted).toBe(true);
    const watchlist = await readAll<{ tmdbId: number; deleted?: boolean }>(store, 'watchlist');
    expect(watchlist[0]?.deleted).toBe(true);
    const lists = await readAll<{ listId: string; deleted?: boolean }>(store, 'lists');
    expect(lists[0]?.deleted).toBe(true);
    const items = await readAll<{ listId: string; deleted?: boolean }>(store, 'listItems');
    expect(items[0]?.deleted).toBe(true);
    // Tombstone ops queued for sync.
    const ops = await readAll<{ entity: string; deleted?: boolean }>(store, 'outbox');
    expect(ops.some((o) => o.entity === 'profile' && o.deleted)).toBe(true);
    // Queries exclude tombstoned data.
    expect(await store.listContinueWatching(10)).toEqual([]);
    const page = await store.listHistory(0, 10);
    expect(page.events).toEqual([]);
    expect(await store.listWatchlist(p.profileId)).toEqual([]);
  });

  it('toggling familyVisible updates the profile and never creates outbox records for the family screen', async () => {
    await ensureFirstProfile(store);
    const p = await createProfile(store, { kind: 'kids', name: 'Kids' });
    await setFamilyVisible(store, p.profileId, true);
    const rows = await readAll<ProfileRow>(store, 'profiles');
    expect(rows.find((r) => r.profileId === p.profileId)?.familyVisible).toBe(true);
    const ops = await readAll<{ entity: string; fields: Record<string, unknown> }>(store, 'outbox');
    expect(ops.some((o) => o.fields['profileId'] === FAMILY_PROFILE_ID)).toBe(false);
    expect(ops.some((o) => o.entity === 'profile')).toBe(true); // profile change is synced
  });

  it('switching the active profile changes progress/history/watchlist selections; torrent library stays shared; active profile never enters the outbox', async () => {
    const p1 = await ensureFirstProfile(store);
    const p2 = await createProfile(store, { kind: 'kids', name: 'Kids' });
    await store.putProgress({ ...PROGRESS, profileId: p1.profileId, tmdbId: 550, durationMs: 100000, positionMs: 5000 });
    await store.putProgress({ ...PROGRESS, profileId: p2.profileId, tmdbId: 100, durationMs: 100000, positionMs: 5000 });
    await store.addHistory({
      eventId: 'ev-1', profileId: p1.profileId, mediaType: 'movie', tmdbId: 550,
      season: 0, episode: 0, positionMs: 0, durationMs: 0, completed: false,
      startedAt: 1000, deviceId: 'dev-1',
    });
    await store.addHistory({
      eventId: 'ev-2', profileId: p2.profileId, mediaType: 'movie', tmdbId: 100,
      season: 0, episode: 0, positionMs: 0, durationMs: 0, completed: false,
      startedAt: 2000, deviceId: 'dev-1',
    });
    await putRaw(store, 'watchlist', {
      profileId: p1.profileId, mediaType: 'movie', tmdbId: 550, addedAt: 1, status: 'added', updatedAt: 1,
    });
    await putRaw(store, 'watchlist', {
      profileId: p2.profileId, mediaType: 'movie', tmdbId: 100, addedAt: 2, status: 'added', updatedAt: 2,
    });
    await putRaw(store, 'torrents', {
      infohash: 'a'.repeat(40), title: 'Shared', sizeBytes: 1,
      addedAt: 1, lastUsedAt: 1, metadataConflict: false, deleted: false, seq: 1,
    });

    // Active = p1 -> selections show p1 only.
    await setActiveProfile(store, p1.profileId);
    expect((await store.listContinueWatching(10, { profileId: p1.profileId })).map((i) => i.tmdbId)).toEqual([550]);
    expect((await store.listHistory(0, 10, { profileId: p1.profileId })).events.map((e) => e.eventId)).toEqual(['ev-1']);
    expect((await store.listWatchlist(p1.profileId)).map((w) => w.tmdbId)).toEqual([550]);

    // Switch active to p2 -> selections follow the active profile.
    await setActiveProfile(store, p2.profileId);
    expect(await getActiveProfileId(store)).toBe(p2.profileId);
    expect((await store.listContinueWatching(10, { profileId: p2.profileId })).map((i) => i.tmdbId)).toEqual([100]);
    expect((await store.listHistory(0, 10, { profileId: p2.profileId })).events.map((e) => e.eventId)).toEqual(['ev-2']);
    expect((await store.listWatchlist(p2.profileId)).map((w) => w.tmdbId)).toEqual([100]);

    // Torrent library is account-level: same records regardless of active profile.
    const torrents = await readAll(store, 'torrents');
    expect(torrents).toHaveLength(1);

    // setActiveProfile itself writes nothing to the outbox (device-local meta).
    const opsBefore = await store.pendingOps(100);
    await setActiveProfile(store, p1.profileId);
    const opsAfter = await store.pendingOps(100);
    expect(opsAfter.map((o) => o.opId)).toEqual(opsBefore.map((o) => o.opId));
  });

  it('migrates legacy records with profile_id=null into the first personal profile without loss', async () => {
    const legacy = [
      {
        profile_id: null,
        mediaType: 'movie' as const,
        tmdbId: 550,
        season: 0,
        episode: 0,
        positionMs: 200000, // > 2% of 5400000 -> eligible for continue-watching
        durationMs: 5400000,
        completed: false,
        updatedAt: 1733900000000,
      },
      {
        profile_id: null,
        mediaType: 'tv' as const,
        tmdbId: 1399,
        season: 1,
        episode: 2,
        positionMs: 100000, // > 2% of 2700000 -> eligible for continue-watching
        durationMs: 2700000,
        completed: false,
        updatedAt: 1733900000001,
      },
    ];
    const migrated = await migrateLegacyRecords(store, legacy);
    expect(migrated).toBe(2);
    const first = (await listProfiles(store))[0];
    expect(first?.name).toBe('Мой профиль');
    const rows = await readAll<Progress>(store, 'progress');
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.profileId === first?.profileId)).toBe(true);
    // Family screen stays empty (virtual): no stored profile row for it.
    expect((await readAll(store, 'profiles')).every((r) => (r as ProfileRow).profileId !== FAMILY_PROFILE_ID)).toBe(true);
    // Migrated progress is queryable.
    expect(await store.listContinueWatching(10)).toHaveLength(2);
  });
});

describe('profiles entity ids (ADR-030 D4.1, phase 1 Task 2)', () => {
  const UUID7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const UUID4_OP_RE = /-4[0-9a-f]{3}-/;

  it('ensureFirstProfile assigns a UUIDv7 profileId by default', async () => {
    const store = new UserDataStore({ factory: new IDBFactory() });
    await store.init('acc1');
    const first = await ensureFirstProfile(store);
    expect(first.profileId).toMatch(UUID7_RE);
  });

  it('ensureFirstProfile uses the injected uuidProvider', async () => {
    const store = new UserDataStore({
      factory: new IDBFactory(),
      uuidProvider: () => 'fixed-v7',
    });
    await store.init('acc1');
    const first = await ensureFirstProfile(store);
    expect(first.profileId).toBe('fixed-v7');
  });

  it('profile outbox opIds stay UUIDv4', async () => {
    const store = new UserDataStore({ factory: new IDBFactory() });
    await store.init('acc1');
    await ensureFirstProfile(store);
    const ops = await readAll<OutboxOp>(store, 'outbox');
    expect(ops.length).toBeGreaterThan(0);
    for (const op of ops) {
      if (op.entity === 'profile') {
        expect(op.opId).toMatch(UUID4_OP_RE);
      }
    }
  });
});

describe('default creation re-issue guard (adr030-002, ADR-030 D2.3)', () => {
  let factory: IDBFactory;
  let store: UserDataStore;

  beforeEach(async () => {
    factory = new IDBFactory();
    store = new UserDataStore({ factory });
    await store.init('acc1');
  });

  /**
   * Simulates the empty-snapshot branch of applyBootstrapSnapshot: the
   * syncable stores are cleared while the outbox (rule 12) and the
   * device-local meta (default marker, activeProfileId) survive.
   */
  async function clearProfilesStore(): Promise<void> {
    const tx = store.database.db.transaction('profiles', 'readwrite');
    tx.objectStore('profiles').clear();
    await txDone(tx);
  }

  it('a pending creation op blocks re-issue: the original row and identity are restored, the op stays queued', async () => {
    const first = await ensureFirstProfile(store);
    await clearProfilesStore();

    const again = await ensureFirstProfile(store);

    // Same identity: no new UUID, no duplicate.
    expect(again.profileId).toBe(first.profileId);
    // The row is restored from the pending creation op.
    const rows = await readAll<ProfileRow>(store, 'profiles');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.profileId).toBe(first.profileId);
    // The creation op is still queued (neither acked nor dropped): it reaches
    // the server through the normal push flow.
    const ops = await readAll<OutboxOp>(store, 'outbox');
    const creation = ops.filter(
      (o) => o.entity === 'profile' && o.entityKey === first.profileId,
    );
    expect(creation).toHaveLength(1);
    expect(creation[0]?.deleted).not.toBe(true);
    // Marker and active profile are untouched (device-local meta survived).
    expect(await store.getDefaultProfileId()).toBe(first.profileId);
    expect(await getActiveProfileId(store)).toBe(first.profileId);
  });

  it('restores the latest local state: a rename before the wipe survives', async () => {
    const first = await ensureFirstProfile(store);
    await renameProfile(store, first.profileId, 'Рабочий');
    await clearProfilesStore();

    const restored = await ensureFirstProfile(store);

    expect(restored.profileId).toBe(first.profileId);
    expect(restored.name).toBe('Рабочий');
  });

  it('a tombstoned last op does not block re-issue: a deleted sole profile is replaced', async () => {
    const first = await ensureFirstProfile(store);
    await deleteProfile(store, first.profileId);
    // The purge layer (app-layer) removes the tombstoned row after retention.
    await clearProfilesStore();

    const second = await ensureFirstProfile(store);

    expect(second.profileId).not.toBe(first.profileId);
    expect(await store.getDefaultProfileId()).toBe(second.profileId);
  });

  it('an acked creation op does not block re-issue (a wiped account is legitimately empty)', async () => {
    const first = await ensureFirstProfile(store);
    const ops = await readAll<OutboxOp>(store, 'outbox');
    await store.ackOps(ops.map((o) => o.opId));
    await clearProfilesStore();

    const second = await ensureFirstProfile(store);

    expect(second.profileId).not.toBe(first.profileId);
    expect(await store.getDefaultProfileId()).toBe(second.profileId);
  });

  it('a tombstoned row is never revived: the guard restores a MISSING row only (Greptile P1, PR #63)', async () => {
    const first = await ensureFirstProfile(store);
    await renameProfile(store, first.profileId, 'Рабочий');
    // A server-side deletion arrived through bootstrap: the local row is now
    // the server's tombstone while the rename op is still queued (rule 12).
    await putRaw(store, 'profiles', {
      ...first,
      name: 'Рабочий',
      deleted: true,
      updatedAt: Date.now(),
    });

    const result = await ensureFirstProfile(store);

    // The tombstone is NOT revived: the creation path re-issues a fresh
    // default profile and moves the marker; the tombstone row stays intact.
    expect(result.profileId).not.toBe(first.profileId);
    const rows = await readAll<ProfileRow>(store, 'profiles');
    expect(rows.find((r) => r.profileId === first.profileId)?.deleted).toBe(true);
    expect(await store.getDefaultProfileId()).toBe(result.profileId);
  });

  it('orders mixed stamped/unstamped ops like the push queue byQueueOrder (Greptile P2, PR #63)', async () => {
    const first = await ensureFirstProfile(store); // stamped creation op
    // An UNSTAMPED op with a NEWER clock value (the device clock moved
    // backward between the two writes): byQueueOrder counts unstamped ops
    // as 0 (oldest), so the stamped creation op is the LAST one.
    await putRaw(store, 'outbox', {
      opId: 'unstamped-op',
      entity: 'profile',
      entityKey: first.profileId,
      fields: { ...first, name: 'Устаревшее' },
      createdAt: Date.now() + 10_000,
    });
    await clearProfilesStore();

    const restored = await ensureFirstProfile(store);

    expect(restored.profileId).toBe(first.profileId);
    // The stamped op wins: a backward clock jump must not let an older
    // unstamped op restore an outdated name.
    expect(restored.name).toBe('Мой профиль');
  });

  it('repairs a dangling activeProfileId when restoring (CodeRabbit Minor, PR #63)', async () => {
    const first = await ensureFirstProfile(store); // P: marker=P, active=P
    const second = await createProfile(store, { kind: 'adult', name: 'Второй' });
    await setActiveProfile(store, second.profileId); // active=Q
    // Empty bootstrap: BOTH rows are cleared, but marker=P and active=Q survive.
    await clearProfilesStore();

    const restored = await ensureFirstProfile(store);

    // P is restored from its pending creation op...
    expect(restored.profileId).toBe(first.profileId);
    // ...and the dangling active selection (Q has no row) is repaired to P
    // in the SAME transaction: P is the only live profile after the restore.
    expect(await getActiveProfileId(store)).toBe(first.profileId);
  });
});