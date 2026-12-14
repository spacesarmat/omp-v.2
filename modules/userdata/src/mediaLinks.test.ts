import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it } from 'vitest';
import { findMediaLinks, linkTorrent, unlinkTorrent } from './mediaLinks.js';
import { listSources, removeSource, upsertSource } from './sources.js';
import { UserDataStore } from './store.js';
import { exportAll } from './export.js';
import { upsertTorrent } from './torrents.js';
import type { Torrent, TorrentMediaLink } from './types.js';

const HEX_A = 'a'.repeat(40);
const HEX_B = 'b'.repeat(40);
const HEX_C = 'c'.repeat(40);
const HEX = 'd'.repeat(40);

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

describe('mediaLinks (task 2.7: torrent <-> media links)', () => {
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

  it('linkTorrent is unique per (infohash, mediaType, tmdbId, season, episode); re-link updates fileIndex/preferred', async () => {
    const first = await linkTorrent(store, { infohash: HEX, media: MOVIE, fileIndex: 0 }, { now });
    expect(first.fileIndex).toBe(0);
    expect(first.preferred).toBe(false); // default
    expect(first.addedAt).toBe(clock);

    clock += 1000;
    const second = await linkTorrent(
      store,
      { infohash: HEX, media: MOVIE, fileIndex: 2, preferred: true },
      { now },
    );
    expect(second.fileIndex).toBe(2); // updated
    expect(second.preferred).toBe(true); // updated
    expect(second.addedAt).toBe(first.addedAt); // addedAt preserved

    expect(await readAll<TorrentMediaLink>(store, 'torrentMediaLinks')).toHaveLength(1);
  });

  it('findMediaLinks returns all variants sorted preferred -> addedAt desc', async () => {
    await linkTorrent(store, { infohash: HEX_A, media: MOVIE }, { now }); // addedAt T, not preferred
    clock += 100;
    await linkTorrent(store, { infohash: HEX_B, media: MOVIE, preferred: true }, { now }); // preferred
    clock += 100;
    await linkTorrent(store, { infohash: HEX_C, media: MOVIE }, { now }); // newest non-preferred

    const links = await findMediaLinks(store, MOVIE);
    expect(links.map((l) => l.infohash)).toEqual([HEX_B, HEX_C, HEX_A]);
  });

  it('unlinkTorrent tombstones the link only; the torrent survives', async () => {
    await upsertTorrent(
      store,
      { infohash: HEX, title: 'T', sizeBytes: 100, media: MOVIE },
      { now },
    );
    clock += 1000;
    await unlinkTorrent(store, { infohash: HEX, media: MOVIE }, { now });

    const links = await readAll<TorrentMediaLink>(store, 'torrentMediaLinks');
    expect(links).toHaveLength(1);
    expect(links[0]?.deleted).toBe(true); // tombstoned, not hard-deleted

    const torrents = await readAll<Torrent>(store, 'torrents');
    expect(torrents).toHaveLength(1);
    expect(torrents[0]?.deleted).toBe(false); // torrent NOT deleted

    const ops = await store.pendingOps(100);
    expect(ops.some((o) => o.entity === 'torrentMediaLinks' && o.deleted)).toBe(true);
    expect(await findMediaLinks(store, MOVIE)).toHaveLength(0); // tombstoned excluded
  });

  it('rejects invalid infohash/media fields before any write', async () => {
    await expect(
      linkTorrent(store, { infohash: 'nope', media: MOVIE }, { now }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      linkTorrent(store, { infohash: HEX, media: { ...MOVIE, tmdbId: 0 } }, { now }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      linkTorrent(store, { infohash: HEX, media: { ...MOVIE, season: -1 } }, { now }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      linkTorrent(
        store,
        {
          infohash: HEX,
          media: { mediaType: 'x' as 'movie', tmdbId: 1, season: 0, episode: 0 },
        },
        { now },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(await readAll(store, 'torrentMediaLinks')).toHaveLength(0);
  });
});

describe('torrentSources (task 2.7: device-local source availability)', () => {
  let factory: IDBFactory;
  let store: UserDataStore;
  const now = (): number => 1733900000000;

  beforeEach(async () => {
    factory = new IDBFactory();
    store = new UserDataStore({ factory, now });
    await store.init('acc1');
  });

  it('upsertSource writes availability rows without touching the outbox', async () => {
    await upsertSource(store, {
      sourceId: 'src-a',
      infohash: HEX_A,
      fileIndex: 0,
      availability: 'present',
    });
    await upsertSource(store, {
      sourceId: 'src-a',
      infohash: HEX_A,
      fileIndex: 1,
      availability: 'missing',
    });
    // Same key updates in place (no second row).
    await upsertSource(store, {
      sourceId: 'src-a',
      infohash: HEX_A,
      fileIndex: 0,
      availability: 'missing',
    });

    const rows = await readAll<{ sourceId: string; availability: string }>(
      store,
      'torrentSources',
    );
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.fileIndex === 0)?.availability).toBe('missing');

    const ops = await store.pendingOps(100);
    expect(ops).toHaveLength(0); // device-local: never queued for sync
  });

  it('listSources filters by sourceId', async () => {
    await upsertSource(store, { sourceId: 'src-a', infohash: HEX_A, fileIndex: 0 });
    await upsertSource(store, { sourceId: 'src-b', infohash: HEX_B, fileIndex: 0 });

    const a = await listSources(store, 'src-a');
    expect(a).toHaveLength(1);
    expect(a[0]?.infohash).toBe(HEX_A);
    expect(await listSources(store, 'src-c')).toHaveLength(0);
    expect(await listSources(store)).toHaveLength(2); // no filter -> all
  });

  it('removeSource deletes every row of that source and never the outbox/torrents', async () => {
    await upsertTorrent(
      store,
      { infohash: HEX, title: 'T', sizeBytes: 10, source: { sourceId: 'src-a' } },
      { now },
    );
    await upsertSource(store, { sourceId: 'src-a', infohash: HEX, fileIndex: 0 });
    await upsertSource(store, { sourceId: 'src-a', infohash: HEX_A, fileIndex: 0 });
    await upsertSource(store, { sourceId: 'src-b', infohash: HEX_B, fileIndex: 0 });

    await removeSource(store, 'src-a');

    expect(await listSources(store, 'src-a')).toHaveLength(0); // cascade
    expect(await listSources(store, 'src-b')).toHaveLength(1); // other sources untouched
    const torrents = await readAll<Torrent>(store, 'torrents');
    expect(torrents).toHaveLength(1); // torrent itself survives
    // Source rows never queue outbox ops; the only ops are the torrent's own.
    const ops = await store.pendingOps(100);
    expect(ops.every((o) => o.entity === 'torrent')).toBe(true);
  });

  it('export never includes torrentSources', async () => {
    await upsertSource(store, { sourceId: 'src-a', infohash: HEX_A, fileIndex: 0 });
    const bundle = await exportAll(store);
    expect(bundle.stores['torrentSources']).toBeUndefined();
    expect(Object.keys(bundle.stores)).not.toContain('torrentSources');
  });

  it('rejects invalid source rows before any write', async () => {
    await expect(
      upsertSource(store, { sourceId: '  ', infohash: HEX_A, fileIndex: 0 }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      upsertSource(store, { sourceId: 's', infohash: 'nope', fileIndex: 0 }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      upsertSource(store, { sourceId: 's', infohash: HEX_A, fileIndex: -1 }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(await listSources(store)).toHaveLength(0);
  });
});