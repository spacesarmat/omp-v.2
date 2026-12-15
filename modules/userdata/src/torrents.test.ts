import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it } from 'vitest';
import { UserDataStore } from './store.js';
import { removeTorrent, upsertTorrent } from './torrents.js';
import type { Torrent, TorrentMediaLink } from './types.js';

const HEX_A = 'a'.repeat(40);
const HEX_B = 'b'.repeat(40);
const HEX_C = 'c'.repeat(40);
const HEX_D = 'd'.repeat(40);
const HEX_M = 'f'.repeat(40);
const HEX_M2 = '0'.repeat(40);
const HEX_M3 = '1'.repeat(40);
const HEX_X = 'e'.repeat(40); // valid hex, absent from the library

const MOVIE = { mediaType: 'movie' as const, tmdbId: 550, season: 0, episode: 0 };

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

describe('torrents (task 2.6: library and duplicate checks)', () => {
  let factory: IDBFactory;
  let store: UserDataStore;
  let clock: number;
  const now = (): number => clock;

  beforeEach(async () => {
    factory = new IDBFactory();
    clock = 1733900000000;
    store = new UserDataStore({ factory, now });
    await store.init('acc1');
  });

  it('exact duplicate: same infohash updates lastUsedAt and source ref, never creates a second record', async () => {
    const first = await upsertTorrent(
      store,
      {
        infohash: HEX_A,
        title: 'Torrent One',
        sizeBytes: 1000,
        fileIndex: 0,
        source: { sourceId: 'src-a' },
      },
      { now },
    );
    expect(first.status).toBe('created');
    expect(first.torrent.infohash).toBe(HEX_A);
    expect(first.torrent.lastUsedAt).toBe(clock);

    clock += 5000;
    const again = await upsertTorrent(
      store,
      {
        infohash: HEX_A.toUpperCase(), // same torrent, magnet-style casing
        title: 'Torrent One',
        sizeBytes: 1000,
        fileIndex: 0,
        source: { sourceId: 'src-a' },
      },
      { now },
    );
    expect(again.status).toBe('existing');
    expect(again.torrent.infohash).toBe(HEX_A);
    expect(again.torrent.lastUsedAt).toBe(clock); // updated

    expect(await readAll(store, 'torrents')).toHaveLength(1); // no duplicate
    expect(await readAll(store, 'torrentSources')).toHaveLength(1); // source ref not duplicated
  });

  it('media duplicate: different infohash for the same media is a warning, both records are created', async () => {
    const first = await upsertTorrent(
      store,
      { infohash: HEX_A, title: 'Version A', sizeBytes: 1000, media: MOVIE, preferred: true },
      { now },
    );
    expect(first.status).toBe('created');

    clock += 1000;
    const second = await upsertTorrent(
      store,
      { infohash: HEX_B, title: 'Version B', sizeBytes: 1100, media: MOVIE, preferred: false },
      { now },
    );
    expect(second.status).toBe('media_conflict');
    expect(second.existingLinks).toHaveLength(1);
    expect(second.existingLinks[0]?.infohash).toBe(HEX_A);
    expect(second.existingLinks[0]?.preferred).toBe(true);

    // The record IS created; preferred is explicit per input.
    const torrents = await readAll<Torrent>(store, 'torrents');
    expect(torrents).toHaveLength(2);
    const links = await readAll<TorrentMediaLink>(store, 'torrentMediaLinks');
    expect(links).toHaveLength(2); // no auto-merge
    expect(links.find((l) => l.infohash === HEX_B)?.preferred).toBe(false);
  });

  it('fuzzy duplicate: similar title/year/size only warns with candidates, never merges', async () => {
    const first = await upsertTorrent(
      store,
      { infohash: HEX_M, title: 'The Matrix', sizeBytes: 1_000_000_000, year: 1999 },
      { now },
    );
    expect(first.status).toBe('created');

    clock += 1000;
    const similar = await upsertTorrent(
      store,
      { infohash: HEX_M2, title: 'the  matrix!', sizeBytes: 1_010_000_000, year: 1999 }, // +1% size
      { now },
    );
    expect(similar.status).toBe('similar');
    expect(similar.candidates).toHaveLength(1);
    expect(similar.candidates[0]?.infohash).toBe(HEX_M);
    expect(await readAll(store, 'torrents')).toHaveLength(2); // no merge

    // Different year -> not similar.
    clock += 1000;
    const other = await upsertTorrent(
      store,
      { infohash: HEX_M3, title: 'The Matrix', sizeBytes: 1_000_000_000, year: 2003 },
      { now },
    );
    expect(other.status).toBe('created');
    expect(other.candidates).toHaveLength(0);
  });

  it('metadata conflict: same infohash with different sizeBytes keeps original fields and flags metadataConflict', async () => {
    await upsertTorrent(
      store,
      { infohash: HEX_C, title: 'Original', sizeBytes: 1000, category: 'movie' },
      { now },
    );

    clock += 10000;
    const again = await upsertTorrent(
      store,
      { infohash: HEX_C, title: 'Different', sizeBytes: 2000, category: 'movie' },
      { now },
    );
    expect(again.status).toBe('existing');
    expect(again.torrent.metadataConflict).toBe(true);

    const row = (await readAll<Torrent>(store, 'torrents'))[0];
    expect(row?.title).toBe('Original'); // not silently overwritten
    expect(row?.sizeBytes).toBe(1000); // not silently overwritten
    expect(row?.lastUsedAt).toBe(clock); // usage tracking still updates
  });

  it('remove tombstones the torrent and its media links; re-adding revives and refreshes addedAt', async () => {
    await upsertTorrent(
      store,
      { infohash: HEX_D, title: 'D', sizeBytes: 500, media: MOVIE },
      { now },
    );

    clock += 1000;
    await removeTorrent(store, HEX_D, { now });
    const tombstoned = (await readAll<Torrent>(store, 'torrents'))[0];
    expect(tombstoned?.deleted).toBe(true);
    const links = await readAll<TorrentMediaLink>(store, 'torrentMediaLinks');
    expect(links[0]?.deleted).toBe(true); // links tombstone with the torrent
    const opsAfterRemove = await store.pendingOps(100);
    expect(opsAfterRemove.some((o) => o.entity === 'torrent' && o.deleted)).toBe(true);

    clock += 2000;
    const revived = await upsertTorrent(
      store,
      { infohash: HEX_D, title: 'D', sizeBytes: 500, media: MOVIE },
      { now },
    );
    expect(revived.status).toBe('created');
    const row = (await readAll<Torrent>(store, 'torrents'))[0];
    expect(row?.deleted).toBe(false); // tombstone lifted
    expect(row?.addedAt).toBe(clock); // addedAt refreshed
    const ops = await store.pendingOps(100);
    expect(ops.some((o) => o.entity === 'torrent' && o.revive)).toBe(true);
  });

  it('rejects invalid infohash/sizeBytes/fileIndex/title before any write', async () => {
    await expect(
      upsertTorrent(store, { infohash: 'nope', title: 'X', sizeBytes: 1 }, { now }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      upsertTorrent(store, { infohash: HEX_X, title: 'X', sizeBytes: -5 }, { now }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      upsertTorrent(store, { infohash: HEX_X, title: 'X', sizeBytes: 5, fileIndex: -1 }, { now }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      upsertTorrent(store, { infohash: HEX_X, title: '   ', sizeBytes: 5 }, { now }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(await readAll(store, 'torrents')).toHaveLength(0); // nothing written
    await expect(removeTorrent(store, HEX_X)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
  });
});