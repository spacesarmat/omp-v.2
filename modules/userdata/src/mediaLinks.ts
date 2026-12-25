/**
 * Torrent <-> media links (plan 2, task 2.7).
 *
 * Spec: docs/knowledge/06-Backend/User Data and Sync.md. A link row is
 * unique per (infohash, mediaType, tmdbId, season, episode); several
 * torrents may link the same media (allowed with a warning - the user
 * picks `preferred`, resolved by seq on the server). Removing a link
 * tombstones only the link; the torrent record survives (removing the
 * torrent itself is removeTorrent in torrents.ts).
 */

import type { UserDataDatabase } from './database.js';
import { normalizeInfohash } from './dedupe.js';
import { UserDataError } from './errors.js';
import { putOpWithQueueOrder, type UserDataStore } from './store.js';
import { compositeKey } from './types.js';
import type { OutboxOp, TorrentMediaLink } from './types.js';
import type { TorrentMediaRef } from './torrents.js';
import { createUuid4, resolveCsprngSource } from './uuid.js';

export interface LinkTorrentInput {
  /** hex (40) or base32 (32, magnet form); normalized to canonical hex. */
  infohash: string;
  media: TorrentMediaRef;
  fileIndex?: number;
  /** Explicit preferred flag (default false on create). */
  preferred?: boolean;
}

export interface LinkOptions {
  /** Epoch-ms clock; injectable for deterministic tests. */
  now?: () => number;
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
    tx.onerror = () => reject(tx.error ?? new Error('transaction error'));
  });
}

let cachedOpId: (() => string) | undefined;

function randomId(): string {
  // ADR-030 Q4: outbox operation ids are v4. Reuse the shared Chromium-53-
  // safe CSPRNG generator instead of the platform UUID API (Chrome 92+,
  // absent on webOS 4.0 - live finding, ADR-033 slice task 5). Fail-closed
  // semantics unchanged: no CSPRNG -> UserDataError('INVALID_INPUT').
  if (cachedOpId === undefined) {
    cachedOpId = createUuid4({ randomSource: resolveCsprngSource() });
  }
  return cachedOpId();
}

function assertValidMedia(media: TorrentMediaRef): void {
  if (
    media.mediaType !== 'movie' &&
    media.mediaType !== 'tv'
  ) {
    throw new UserDataError(
      'INVALID_INPUT',
      "media.mediaType must be 'movie' or 'tv'",
    );
  }
  if (!Number.isInteger(media.tmdbId) || media.tmdbId <= 0) {
    throw new UserDataError(
      'INVALID_INPUT',
      'media.tmdbId must be a positive integer',
    );
  }
  if (!Number.isInteger(media.season) || media.season < 0) {
    throw new UserDataError(
      'INVALID_INPUT',
      'media.season must be an integer >= 0',
    );
  }
  if (!Number.isInteger(media.episode) || media.episode < 0) {
    throw new UserDataError(
      'INVALID_INPUT',
      'media.episode must be an integer >= 0',
    );
  }
}

function linkKey(link: TorrentMediaLink): string {
  return compositeKey([
    link.infohash,
    link.mediaType,
    link.tmdbId,
    link.season,
    link.episode,
  ]);
}

async function getLink(
  db: UserDataDatabase,
  infohash: string,
  media: TorrentMediaRef,
): Promise<TorrentMediaLink | undefined> {
  const tx = db.db.transaction('torrentMediaLinks', 'readonly');
  const request = tx.objectStore('torrentMediaLinks').get([
    infohash,
    media.mediaType,
    media.tmdbId,
    media.season,
    media.episode,
  ] as IDBValidKey);
  const row = await new Promise<TorrentMediaLink | undefined>(
    (resolve, reject) => {
      request.onsuccess = () =>
        resolve(request.result as TorrentMediaLink | undefined);
      request.onerror = () => reject(request.error);
    },
  );
  await txDone(tx);
  return row;
}

/**
 * Creates or updates a torrent <-> media link. The row is unique per
 * (infohash, mediaType, tmdbId, season, episode): re-linking updates
 * fileIndex/preferred in place (addedAt is preserved) and never creates a
 * second row. The torrent record itself is NOT created here - link an
 * existing torrent or use upsertTorrent with `media`.
 */
export async function linkTorrent(
  store: UserDataStore,
  input: LinkTorrentInput,
  opts: LinkOptions = {},
): Promise<TorrentMediaLink> {
  const db = store.database;
  const now = opts.now ?? (() => Date.now());
  const infohash = normalizeInfohash(input.infohash);
  assertValidMedia(input.media);
  if (
    input.fileIndex !== undefined &&
    (!Number.isInteger(input.fileIndex) || input.fileIndex < 0)
  ) {
    throw new UserDataError(
      'INVALID_INPUT',
      'fileIndex must be an integer >= 0',
    );
  }
  const ts = now();

  const existing = await getLink(db, infohash, input.media);
  // Re-linking a tombstoned row is a revival (rule 11): the op carries the
  // OBSERVED tombstone seq in baseSeq (never rebased - rule 13 exception).
  const linkRevive = existing !== undefined && existing.deleted === true;
  const link: TorrentMediaLink =
    existing !== undefined
      ? {
          ...existing,
          ...(input.fileIndex !== undefined
            ? { fileIndex: input.fileIndex }
            : {}),
          preferred: input.preferred ?? existing.preferred,
          deleted: false, // re-linking lifts a tombstone without touching addedAt
        }
      : {
          infohash,
          mediaType: input.media.mediaType,
          tmdbId: input.media.tmdbId,
          season: input.media.season,
          episode: input.media.episode,
          ...(input.fileIndex !== undefined
            ? { fileIndex: input.fileIndex }
            : {}),
          preferred: input.preferred ?? false,
          addedAt: ts,
          deleted: false,
        };

  const tx = db.db.transaction(['torrentMediaLinks', 'outbox', 'meta'], 'readwrite');
  tx.objectStore('torrentMediaLinks').put(link);
  const linkOp = {
    opId: randomId(),
    entity: 'torrentMediaLinks',
    entityKey: linkKey(link),
    fields: { ...link },
    intent: 'add',
    ...(linkRevive ? { revive: true } : {}),
    ...(linkRevive && existing !== undefined && existing.seq !== undefined
      ? { baseSeq: existing.seq }
      : {}),
    createdAt: ts,
  } satisfies OutboxOp;
  putOpWithQueueOrder(tx, linkOp);
  await txDone(tx);

  return link;
}

/**
 * Returns every live link for one media (movie: season/episode = 0),
 * sorted preferred first, then newest first (addedAt desc). Tombstoned
 * links are excluded.
 */
export async function findMediaLinks(
  store: UserDataStore,
  media: TorrentMediaRef,
): Promise<TorrentMediaLink[]> {
  assertValidMedia(media);
  const db = store.database;
  const tx = db.db.transaction('torrentMediaLinks', 'readonly');
  const request = tx.objectStore('torrentMediaLinks').getAll();
  const rows = await new Promise<TorrentMediaLink[]>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result as TorrentMediaLink[]);
    request.onerror = () => reject(request.error);
  });
  await txDone(tx);

  return rows
    .filter(
      (l) =>
        l.deleted !== true &&
        l.mediaType === media.mediaType &&
        l.tmdbId === media.tmdbId &&
        l.season === media.season &&
        l.episode === media.episode,
    )
    .sort((a, b) => {
      const pref = Number(b.preferred) - Number(a.preferred);
      if (pref !== 0) {
        return pref;
      }
      return b.addedAt - a.addedAt;
    });
}

/**
 * Removes a torrent <-> media link: tombstones the link row only and queues
 * a tombstone op. The torrent record survives (removing the torrent is a
 * separate explicit action, spec). Idempotent for unknown/tombstoned links.
 */
export async function unlinkTorrent(
  store: UserDataStore,
  input: LinkTorrentInput,
  opts: LinkOptions = {},
): Promise<void> {
  const db = store.database;
  const now = opts.now ?? (() => Date.now());
  const infohash = normalizeInfohash(input.infohash);
  assertValidMedia(input.media);
  const ts = now();

  const existing = await getLink(db, infohash, input.media);
  if (existing === undefined || existing.deleted === true) {
    return; // idempotent
  }
  const tombstoned: TorrentMediaLink = { ...existing, deleted: true };

  const tx = db.db.transaction(['torrentMediaLinks', 'outbox', 'meta'], 'readwrite');
  tx.objectStore('torrentMediaLinks').put(tombstoned);
  const unlinkOp = {
    opId: randomId(),
    entity: 'torrentMediaLinks',
    entityKey: linkKey(tombstoned),
    fields: { ...tombstoned },
    deleted: true,
    createdAt: ts,
  } satisfies OutboxOp;
  putOpWithQueueOrder(tx, unlinkOp);
  await txDone(tx);
}
