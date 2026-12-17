import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it } from 'vitest';
import { UserDataStore } from './store.js';
import { removeTorrent, resolveTorrentMetadataConflict, upsertTorrent } from './torrents.js';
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

async function putRow(store: UserDataStore, name: string, record: unknown): Promise<void> {
  const tx = store.database.db.transaction(name, 'readwrite');
  tx.objectStore(name).put(record);
  await txDone(tx);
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
    // ADR-019 amendment: the diverging (attempted) metadata is persisted
    // as the durable record of the pending confirmation.
    expect(row?.conflictingMetadata).toEqual({
      title: 'Different',
      sizeBytes: 2000,
      category: 'movie',
    });
    // Provenance (CodeRabbit Minor, PR #52): a purely local raise marks
    // 'local' - THIS device raised the conflict, the server never saw it.
    expect(row?.conflictOrigin).toBe('local');
  });

  it('a local divergence on an ALREADY-flagged row keeps the existing provenance', async () => {
    // The flag was raised by the server (delivered by a pull); this device
    // now attempts its own diverging upsert. The flag is not re-raised, so
    // the origin stays 'server' (the conflict did not originate here).
    await putRow(store, 'torrents', {
      infohash: HEX_C,
      title: 'Server title',
      sizeBytes: 500,
      addedAt: 1,
      lastUsedAt: 1,
      metadataConflict: true,
      conflictOrigin: 'server',
      seq: 7,
    });
    const again = await upsertTorrent(
      store,
      { infohash: HEX_C, title: 'Different', sizeBytes: 900 },
      { now },
    );
    expect(again.torrent.metadataConflict).toBe(true);
    expect(again.torrent.conflictOrigin).toBe('server'); // not overwritten
    expect(again.torrent.conflictingMetadata).toEqual({ title: 'Different', sizeBytes: 900 });
  });

  it('revival of a flagged row clears the marker, the snapshot AND the provenance', async () => {
    await upsertTorrent(store, { infohash: HEX_D, title: 'D', sizeBytes: 500 }, { now });
    clock += 10000;
    await upsertTorrent(store, { infohash: HEX_D, title: 'D2', sizeBytes: 600 }, { now });
    const flagged = (await readAll<Torrent>(store, 'torrents'))[0]!;
    expect(flagged.metadataConflict).toBe(true);
    expect(flagged.conflictOrigin).toBe('local');

    clock += 1000;
    await removeTorrent(store, HEX_D, { now }); // tombstone the flagged row
    clock += 2000;
    const revived = await upsertTorrent(store, { infohash: HEX_D, title: 'D3', sizeBytes: 700 }, { now });
    expect(revived.status).toBe('created'); // revival path
    const row = (await readAll<Torrent>(store, 'torrents'))[0]!;
    expect(row.deleted).toBe(false);
    expect(row.metadataConflict).toBe(false); // server resets on revival too
    expect(row.conflictingMetadata).toBeUndefined();
    expect(row.conflictOrigin).toBeUndefined(); // ...and so does the provenance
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

describe('resolveTorrentMetadataConflict (ADR-019 amendment: revision-bound ack)', () => {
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

  /** Creates a row, then diverges it locally -> marker + conflictingMetadata. */
  async function conflictedRow(): Promise<Torrent> {
    await upsertTorrent(
      store,
      { infohash: HEX_C, title: 'Original', sizeBytes: 1000, category: 'movie', year: 1999 },
      { now },
    );
    clock += 10000;
    await upsertTorrent(
      store,
      { infohash: HEX_C, title: 'Different', sizeBytes: 2000, category: 'movie' },
      { now },
    );
    return (await readAll<Torrent>(store, 'torrents'))[0]!;
  }

  it('keepLocal: writes the diverging metadata, clears the pending state, queues a bound ack op', async () => {
    const before = await conflictedRow();
    expect(before.metadataConflict).toBe(true);
    expect(before.conflictingMetadata?.title).toBe('Different');

    clock += 5000;
    const resolved = await resolveTorrentMetadataConflict(store, HEX_C, 'keepLocal', { now });

    // The confirmed record IS the diverging snapshot.
    expect(resolved.title).toBe('Different');
    expect(resolved.sizeBytes).toBe(2000);
    expect(resolved.metadataConflict).toBe(false);
    expect(resolved.conflictingMetadata).toBeUndefined();
    // The confirmation is resolved: the provenance goes with the flag.
    expect(resolved.conflictOrigin).toBeUndefined();
    expect(resolved.lastUsedAt).toBe(clock);
    // Optimistic local write; the seq of the last observed revision is kept
    // for the next rebind.
    expect(resolved.seq).toBe(before.seq);

    const row = (await readAll<Torrent>(store, 'torrents'))[0]!;
    expect(row.title).toBe('Different');
    expect(row.conflictingMetadata).toBeUndefined();
    expect(row.conflictOrigin).toBeUndefined();

    const ackOp = (await store.pendingOps(100)).find(
      (o) => o.entity === 'torrent' && o.fields['ackMetadataConflict'] === true,
    )!;
    expect(ackOp.intent).toBe('update');
    expect(ackOp.fields['ackMetadataConflict']).toBe(true);
    expect(ackOp.fields['title']).toBe('Different');
    expect(ackOp.fields['sizeBytes']).toBe(2000);
    expect(ackOp.fields['metadataConflict']).toBe(false);
    // The client-only snapshot (and its provenance) never travel in the ack
    // op's fields.
    expect(ackOp.fields['conflictingMetadata']).toBeUndefined();
    expect(ackOp.fields['conflictOrigin']).toBeUndefined();
    // No observed server seq -> the ack is unbound (the server applies it
    // against the current state).
    expect(ackOp.baseSeq).toBeUndefined();
    expect(typeof ackOp.queueOrder).toBe('number'); // stampQueueOrders ran
  });

  it('keepLocal: category/year missing from the snapshot are inherited from the row', async () => {
    await upsertTorrent(
      store,
      { infohash: HEX_C, title: 'Original', sizeBytes: 1000, category: 'movie', year: 1999 },
      { now },
    );
    // The diverging attempt carries no category/year: an omission must
    // never clear the stored values (the wire writes them as NULL).
    clock += 10000;
    await upsertTorrent(store, { infohash: HEX_C, title: 'Different', sizeBytes: 2000 }, { now });
    const row = (await readAll<Torrent>(store, 'torrents'))[0]!;
    expect(row.conflictingMetadata).toEqual({ title: 'Different', sizeBytes: 2000 });

    const resolved = await resolveTorrentMetadataConflict(store, HEX_C, 'keepLocal', { now });
    expect(resolved.title).toBe('Different');
    expect(resolved.sizeBytes).toBe(2000);
    expect(resolved.category).toBe('movie'); // inherited from the row
    expect(resolved.year).toBe(1999); // inherited from the row
  });

  it('acceptServer: keeps the stored metadata, clears the pending state, queues an ack op', async () => {
    await conflictedRow();

    const resolved = await resolveTorrentMetadataConflict(store, HEX_C, 'acceptServer', { now });
    expect(resolved.title).toBe('Original'); // the server's preserved metadata
    expect(resolved.sizeBytes).toBe(1000);
    expect(resolved.metadataConflict).toBe(false);
    expect(resolved.conflictingMetadata).toBeUndefined();
    expect(resolved.conflictOrigin).toBeUndefined(); // provenance goes with the flag

    const ackOp = (await store.pendingOps(100)).find(
      (o) => o.entity === 'torrent' && o.fields['ackMetadataConflict'] === true,
    )!;
    expect(ackOp.fields['ackMetadataConflict']).toBe(true);
    expect(ackOp.fields['title']).toBe('Original');
    expect(ackOp.fields['sizeBytes']).toBe(1000);
    expect(ackOp.fields['conflictingMetadata']).toBeUndefined();
    expect(ackOp.fields['conflictOrigin']).toBeUndefined();
  });

  it('binds baseSeq to the last observed server seq (rule 3)', async () => {
    await conflictedRow();
    // Simulate a delivered revision: the row observed the server seq.
    await putRow(store, 'torrents', {
      ...(await readAll<Torrent>(store, 'torrents'))[0]!,
      seq: 42,
    });

    await resolveTorrentMetadataConflict(store, HEX_C, 'acceptServer', { now });
    const ackOp = (await store.pendingOps(100)).find(
      (o) => o.entity === 'torrent' && o.fields['ackMetadataConflict'] === true,
    )!;
    expect(ackOp.baseSeq).toBe(42);
  });

  it('rejects INVALID_INPUT for absent, deleted, unconflicted and snapshot-less rows', async () => {
    // Absent record.
    await expect(
      resolveTorrentMetadataConflict(store, HEX_X, 'keepLocal', { now }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    // No pending conflict.
    await upsertTorrent(store, { infohash: HEX_C, title: 'Clean', sizeBytes: 100 }, { now });
    await expect(
      resolveTorrentMetadataConflict(store, HEX_C, 'acceptServer', { now }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    // Tombstoned row with a stale marker.
    await putRow(store, 'torrents', {
      infohash: HEX_D,
      title: 'Gone',
      sizeBytes: 1,
      addedAt: 1,
      lastUsedAt: 1,
      metadataConflict: true,
      conflictingMetadata: { title: 'Gone 2', sizeBytes: 2 },
      deleted: true,
    });
    await expect(
      resolveTorrentMetadataConflict(store, HEX_D, 'keepLocal', { now }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    // Marker without the snapshot (the post-intervening-pull race state):
    // keepLocal has nothing to write back - no silent fallback.
    await putRow(store, 'torrents', {
      infohash: HEX_B,
      title: 'Pending',
      sizeBytes: 5,
      addedAt: 1,
      lastUsedAt: 1,
      metadataConflict: true,
    });
    await expect(
      resolveTorrentMetadataConflict(store, HEX_B, 'keepLocal', { now }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    // ...while acceptServer recovers from that state.
    await expect(
      resolveTorrentMetadataConflict(store, HEX_B, 'acceptServer', { now }),
    ).resolves.toMatchObject({ metadataConflict: false });
  });

  // CodeRabbit Major, PR #52: the resolve read + write must be ONE transaction.
  // A separate read followed by a write let a pull tombstone committed BETWEEN
  // them be overwritten by the stale resolution write - a resurrected live row
  // whose later ack the server rejected TOMBSTONED. With the single-tx recheck
  // the tombstone can never be lost: it lands either before the resolver's
  // transaction (the resolver reads deleted and refuses) or after it (the
  // resolver writes, the tombstone then overwrites). Either way the final row
  // stays DELETED.
  it('a tombstone committed concurrently with the resolve is never overwritten (single-tx recheck)', async () => {
    await conflictedRow();
    const liveRow = (await readAll<Torrent>(store, 'torrents'))[0]!;

    // Start the resolver WITHOUT awaiting: its transaction is created and the
    // get issued synchronously, then control returns at the first await. No
    // await may sit between this call and the tombstone transaction below -
    // IndexedDB serializes same-store transactions in CREATION order, so the
    // resolver's transaction runs first and the tombstone second (the old
    // two-transaction flow let the tombstone land between the read and the
    // write, which the write then overwrote).
    const resolving = resolveTorrentMetadataConflict(store, HEX_C, 'keepLocal', { now });
    const tx = store.database.db.transaction('torrents', 'readwrite');
    tx.objectStore('torrents').put({ ...liveRow, deleted: true, lastUsedAt: clock });
    await txDone(tx);

    // The resolver either resolved (it read the live row before the tombstone)
    // or refused (it read the tombstone) - the tombstone must WIN regardless.
    await resolving.catch(() => undefined);

    const row = (await readAll<Torrent>(store, 'torrents'))[0]!;
    expect(row.deleted).toBe(true); // never resurrected into a live row
  });
});