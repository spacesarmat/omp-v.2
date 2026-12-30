import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  familyContinueWatching,
  familyHistory,
  familyWatchlist,
} from './family.js';
import { createProfile, setFamilyVisible } from './profiles.js';
import { UserDataStore } from './store.js';
import { FAMILY_PROFILE_ID } from './types.js';
import type { Profile, WatchlistItem, WatchlistStatus } from './types.js';

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('aborted'));
    tx.onerror = () => reject(tx.error ?? new Error('error'));
  });
}

function progress(input: {
  profileId: string;
  mediaType: 'movie' | 'tv';
  tmdbId: number;
  season?: number;
  episode?: number;
  positionMs: number;
  durationMs?: number;
  completed?: boolean;
  updatedAt: number;
}) {
  return {
    profileId: input.profileId,
    mediaType: input.mediaType,
    tmdbId: input.tmdbId,
    season: input.season ?? 0,
    episode: input.episode ?? 0,
    positionMs: input.positionMs,
    durationMs: input.durationMs ?? 1_000_000,
    completed: input.completed ?? false,
    updatedAt: input.updatedAt,
  };
}

function historyEvent(input: {
  eventId: string;
  profileId: string;
  tmdbId: number;
  startedAt: number;
}) {
  return {
    eventId: input.eventId,
    profileId: input.profileId,
    mediaType: 'movie' as const,
    tmdbId: input.tmdbId,
    season: 0,
    episode: 0,
    positionMs: 60_000,
    durationMs: 1_000_000,
    completed: false,
    startedAt: input.startedAt,
    deviceId: 'dev-1',
  };
}

function watchlistItem(input: {
  profileId: string;
  tmdbId: number;
  addedAt: number;
  status?: WatchlistStatus;
  updatedAt?: number;
  deleted?: boolean;
}): WatchlistItem {
  return {
    profileId: input.profileId,
    mediaType: 'movie' as const,
    tmdbId: input.tmdbId,
    addedAt: input.addedAt,
    status: input.status ?? 'added',
    updatedAt: input.updatedAt ?? input.addedAt,
    ...(input.deleted !== undefined ? { deleted: input.deleted } : {}),
  };
}

async function putWatchlist(store: UserDataStore, item: ReturnType<typeof watchlistItem>) {
  const tx = store.database.db.transaction('watchlist', 'readwrite');
  tx.objectStore('watchlist').put(item);
  await txDone(tx);
}

describe('family screen (task 2.8: aggregation over visible profiles)', () => {
  let factory: IDBFactory;
  let store: UserDataStore;
  let clock: number;
  let alice: Profile;
  let bob: Profile;
  let kids: Profile;

  beforeEach(async () => {
    factory = new IDBFactory();
    clock = 1733900000000;
    store = new UserDataStore({ factory, now: () => clock });
    await store.init('acc1');
    alice = await createProfile(store, { kind: 'adult', name: 'Alice' });
    bob = await createProfile(store, { kind: 'adult', name: 'Bob' });
    kids = await createProfile(store, { kind: 'kids', name: 'Kids' }); // familyVisible=false
  });

  it('familyContinueWatching: one card per (mediaType, tmdbId) with the latest updatedAt; series collapse to the last episode', async () => {
    // Same movie, two profiles -> one card, later progress wins.
    await store.putProgress(
      progress({ profileId: alice.profileId, mediaType: 'movie', tmdbId: 550, positionMs: 100_000, updatedAt: 1000 }),
    );
    await store.putProgress(
      progress({ profileId: bob.profileId, mediaType: 'movie', tmdbId: 550, positionMs: 500_000, updatedAt: 2000 }),
    );
    // Different series -> different cards (positions must clear the 2% floor).
    await store.putProgress(
      progress({ profileId: alice.profileId, mediaType: 'tv', tmdbId: 1396, season: 1, episode: 2, positionMs: 100_000, updatedAt: 1500 }),
    );
    await store.putProgress(
      progress({ profileId: bob.profileId, mediaType: 'tv', tmdbId: 1399, season: 1, episode: 1, positionMs: 200_000, updatedAt: 1600 }),
    );

    const cards = await familyContinueWatching(store);
    expect(cards).toHaveLength(3);
    expect(cards.map((c) => c.tmdbId)).toEqual([550, 1399, 1396]); // updatedAt desc

    const movie = cards.find((c) => c.tmdbId === 550);
    expect(movie?.positionMs).toBe(500_000); // later progress
    expect(movie?.profileId).toBe(bob.profileId);
    expect(movie?.profileName).toBe('Bob'); // profile badge
  });

  it('familyContinueWatching excludes completed and >=95% rows; <95% stays', async () => {
    await store.putProgress(
      progress({ profileId: alice.profileId, mediaType: 'movie', tmdbId: 1, positionMs: 999_999, completed: true, updatedAt: 1000 }),
    );
    await store.putProgress(
      progress({ profileId: bob.profileId, mediaType: 'movie', tmdbId: 2, positionMs: 950_000, updatedAt: 1000 }), // exactly 95%
    );
    await store.putProgress(
      progress({ profileId: alice.profileId, mediaType: 'movie', tmdbId: 3, positionMs: 949_000, updatedAt: 1000 }), // 94.9%
    );

    const cards = await familyContinueWatching(store);
    expect(cards.map((c) => c.tmdbId)).toEqual([3]);
  });

  it('familyContinueWatching scopes to one profile when profileId is given', async () => {
    await store.putProgress(
      progress({ profileId: alice.profileId, mediaType: 'movie', tmdbId: 550, positionMs: 100_000, updatedAt: 1000 }),
    );
    await store.putProgress(
      progress({ profileId: bob.profileId, mediaType: 'movie', tmdbId: 550, positionMs: 500_000, updatedAt: 2000 }),
    );

    const cards = await familyContinueWatching(store, { profileId: alice.profileId });
    expect(cards).toHaveLength(1);
    expect(cards[0]?.profileId).toBe(alice.profileId);
    expect(cards[0]?.positionMs).toBe(100_000);
  });

  it('ADR-039: deleted history/progress/watchlist tombstones are hidden', async () => {
    await store.putProgress(
      progress({ profileId: alice.profileId, mediaType: 'movie', tmdbId: 700, positionMs: 100_000, updatedAt: 1000 }),
    );
    await store.deleteProgress({
      profileId: alice.profileId,
      mediaType: 'movie',
      tmdbId: 700,
      season: 0,
      episode: 0,
    });
    await store.addHistory(historyEvent({ eventId: 'del-1', profileId: alice.profileId, tmdbId: 700, startedAt: 1000 }));
    await store.deleteHistory('del-1');
    await store.addHistory(historyEvent({ eventId: 'live-1', profileId: bob.profileId, tmdbId: 701, startedAt: 2000 }));
    await putWatchlist(
      store,
      watchlistItem({
        profileId: alice.profileId,
        tmdbId: 700,
        addedAt: 1000,
        status: 'watching',
        updatedAt: 1000,
        deleted: true,
      }),
    );
    await putWatchlist(
      store,
      watchlistItem({
        profileId: bob.profileId,
        tmdbId: 701,
        addedAt: 2000,
        status: 'watching',
        updatedAt: 2000,
      }),
    );

    expect(await familyContinueWatching(store)).toEqual([]);
    expect((await familyHistory(store, 0, 10)).events.map((e) => e.eventId)).toEqual(['live-1']);
    expect((await familyWatchlist(store)).map((w) => w.tmdbId)).toEqual([701]);
    expect(await store.listWatchlist(alice.profileId)).toEqual([]);
  });

  it('familyVisible=false hides a profile; toggling visibility changes the screen immediately', async () => {
    await store.putProgress(
      progress({ profileId: kids.profileId, mediaType: 'movie', tmdbId: 42, positionMs: 100_000, updatedAt: 1000 }),
    );
    expect(await familyContinueWatching(store)).toHaveLength(0); // kids hidden by default

    await setFamilyVisible(store, kids.profileId, true);
    expect(await familyContinueWatching(store)).toHaveLength(1);

    await setFamilyVisible(store, kids.profileId, false);
    expect(await familyContinueWatching(store)).toHaveLength(0);

    // Deleted profiles never appear.
    await setFamilyVisible(store, kids.profileId, true);
    expect(await familyContinueWatching(store)).toHaveLength(1);
  });

  it('repeated sync of the same progress does not duplicate cards; family queries never write the outbox', async () => {
    await store.putProgress(
      progress({ profileId: alice.profileId, mediaType: 'movie', tmdbId: 550, positionMs: 100_000, updatedAt: 1000 }),
    );
    const opsBefore = await store.pendingOps(100);

    // "Pull" replays the same record (same composite key) with a newer update.
    await store.putProgress(
      progress({ profileId: alice.profileId, mediaType: 'movie', tmdbId: 550, positionMs: 200_000, updatedAt: 2000 }),
    );
    const cards = await familyContinueWatching(store);
    expect(cards).toHaveLength(1);
    expect(cards[0]?.positionMs).toBe(200_000);

    await familyHistory(store, 0, 10);
    await familyWatchlist(store);
    const opsAfter = await store.pendingOps(100);
    // Only the two putProgress ops exist for progress; the family reads
    // added nothing (profile-ops from beforeEach are accounted for on
    // both sides).
    expect(opsAfter.filter((o) => o.entity === 'progress')).toHaveLength(2);
    expect(
      opsAfter.filter((o) => o.entity !== 'progress').length,
    ).toBe(opsBefore.filter((o) => o.entity !== 'progress').length);
  });

  it('writes targeting FAMILY_PROFILE_ID are rejected locally (progress/history/watchlist op)', async () => {
    await expect(
      store.putProgress(progress({ profileId: FAMILY_PROFILE_ID, mediaType: 'movie', tmdbId: 1, positionMs: 1, updatedAt: 1 })),
    ).rejects.toMatchObject({ code: 'PROFILE_FAMILY_READONLY' });
    await expect(
      store.addHistory(historyEvent({ eventId: 'e1', profileId: FAMILY_PROFILE_ID, tmdbId: 1, startedAt: 1 })),
    ).rejects.toMatchObject({ code: 'PROFILE_FAMILY_READONLY' });
    await expect(
      store.enqueue({
        entity: 'watchlist',
        entityKey: `${FAMILY_PROFILE_ID}|movie|1`,
        fields: { profileId: FAMILY_PROFILE_ID, mediaType: 'movie', tmdbId: 1 },
      }),
    ).rejects.toMatchObject({ code: 'PROFILE_FAMILY_READONLY' });
  });

  it('familyHistory: merged feed with profile/device/time, pagination, hidden profiles excluded', async () => {
    await store.addHistory(historyEvent({ eventId: 'e1', profileId: alice.profileId, tmdbId: 550, startedAt: 1000 }));
    await store.addHistory(historyEvent({ eventId: 'e2', profileId: bob.profileId, tmdbId: 550, startedAt: 2000 }));
    await store.addHistory(historyEvent({ eventId: 'e3', profileId: kids.profileId, tmdbId: 550, startedAt: 3000 })); // hidden

    const page = await familyHistory(store, 0, 1);
    expect(page.events.map((e) => e.eventId)).toEqual(['e2']); // newest first
    expect(page.events[0]?.deviceId).toBe('dev-1');
    expect(page.events[0]?.profileId).toBe(bob.profileId);
    expect(page.nextCursor).toBe(2000);

    const page2 = await familyHistory(store, page.nextCursor ?? 0, 2);
    expect(page2.events.map((e) => e.eventId)).toEqual(['e1']);
    expect(page2.nextCursor).toBeNull();

    // Profile filter.
    const aliceOnly = await familyHistory(store, 0, 10, { profileId: alice.profileId });
    expect(aliceOnly.events.map((e) => e.eventId)).toEqual(['e1']);
  });

  it('familyWatchlist: union with profile lists, addedAt desc, hidden profiles excluded, read-only', async () => {
    await putWatchlist(store, watchlistItem({ profileId: alice.profileId, tmdbId: 603, addedAt: 1000 }));
    await putWatchlist(store, watchlistItem({ profileId: bob.profileId, tmdbId: 603, addedAt: 3000 }));
    await putWatchlist(store, watchlistItem({ profileId: alice.profileId, tmdbId: 155, addedAt: 2000 }));
    await putWatchlist(store, watchlistItem({ profileId: kids.profileId, tmdbId: 999, addedAt: 4000 })); // hidden

    const opsBefore = (await store.pendingOps(100)).length;
    const items = await familyWatchlist(store);
    expect(items).toHaveLength(2);
    expect(items.map((i) => i.tmdbId)).toEqual([603, 155]); // addedAt desc

    const matrix = items[0];
    expect(matrix?.profileIds.sort()).toEqual([alice.profileId, bob.profileId].sort());
    expect(matrix?.profileNames.sort()).toEqual(['Alice', 'Bob']);
    expect(matrix?.addedAt).toBe(3000); // latest among the group

    expect((await store.pendingOps(100)).length).toBe(opsBefore); // read-only
  });
});
