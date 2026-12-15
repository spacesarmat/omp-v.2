/**
 * Torrent library and duplicate checks (plan 2, task 2.6).
 *
 * Spec: docs/knowledge/06-Backend/User Data and Sync.md («Дубликаты торрентов»).
 * - The canonical key is the infohash (lowercase hex); the same infohash
 *   merges into ONE record (source refs and media links are added, no
 *   duplicate record).
 * - Different torrents for one media are allowed WITH a warning: the record
 *   is created and the user picks `preferred` explicitly.
 * - Fuzzy matches (similar title + year + size within 2%) only warn with
 *   candidates; they never merge.
 * - Metadata mismatch (different sizeBytes/title for the same infohash) sets
 *   metadataConflict=true and keeps the original fields (UI confirms later).
 * - Removing from the library tombstones the record (and its media links);
 *   re-adding revives the tombstone and refreshes addedAt. TorrServer itself
 *   is untouched (separate explicit action, spec).
 */

import type { UserDataDatabase } from './database.js';
import {
  assertValidFileIndex,
  assertValidSizeBytes,
  normalizeInfohash,
} from './dedupe.js';
import { UserDataError } from './errors.js';
import { stampQueueOrders, type UserDataStore } from './store.js';
import {
  compositeKey,
  type MediaType,
  type OutboxOp,
  type Torrent,
  type TorrentMediaLink,
} from './types.js';

export interface TorrentSourceRef {
  sourceId: string;
}

export interface TorrentMediaRef {
  mediaType: MediaType;
  tmdbId: number;
  season: number;
  episode: number;
}

export interface UpsertTorrentInput {
  /** hex (40) or base32 (32, magnet form); normalized to canonical hex. */
  infohash: string;
  title: string;
  sizeBytes: number;
  category?: string;
  year?: number;
  fileIndex?: number;
  /** Explicit preferred flag for the media link (default false). */
  preferred?: boolean;
  /** Device-local source reference (torrentSources; never synced). */
  source?: TorrentSourceRef;
  /** Media to link the torrent to (creates/updates a torrentMediaLinks row). */
  media?: TorrentMediaRef;
}

export interface SimilarCandidate {
  infohash: string;
  title: string;
  sizeBytes: number;
  year?: number;
}

export type UpsertStatus =
  | 'created'
  | 'existing'
  | 'media_conflict'
  | 'similar';

export interface UpsertTorrentResult {
  status: UpsertStatus;
  torrent: Torrent;
  /** Live links of OTHER torrents for the same media (media_conflict only). */
  existingLinks: TorrentMediaLink[];
  /** Fuzzy matches (similar status only); never merged automatically. */
  candidates: SimilarCandidate[];
}

export interface UpsertOptions {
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

function randomId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  throw new UserDataError(
    'INVALID_INPUT',
    'crypto.randomUUID is unavailable in this runtime',
  );
}

async function getAll<T>(db: UserDataDatabase, name: string): Promise<T[]> {
  const tx = db.db.transaction(name, 'readonly');
  const request = tx.objectStore(name).getAll();
  const rows = await new Promise<T[]>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result as T[]);
    request.onerror = () => reject(request.error);
  });
  await txDone(tx);
  return rows;
}

async function getTorrent(
  db: UserDataDatabase,
  infohash: string,
): Promise<Torrent | undefined> {
  const tx = db.db.transaction('torrents', 'readonly');
  const request = tx.objectStore('torrents').get(infohash);
  const row = await new Promise<Torrent | undefined>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result as Torrent | undefined);
    request.onerror = () => reject(request.error);
  });
  await txDone(tx);
  return row;
}

async function getLink(
  db: UserDataDatabase,
  key: readonly (string | number)[],
): Promise<TorrentMediaLink | undefined> {
  const tx = db.db.transaction('torrentMediaLinks', 'readonly');
  const request = tx.objectStore('torrentMediaLinks').get(key as IDBValidKey);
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

function linkKey(link: TorrentMediaLink): string {
  return compositeKey([
    link.infohash,
    link.mediaType,
    link.tmdbId,
    link.season,
    link.episode,
  ]);
}

// ---------- fuzzy matching (title + year + size +/-2%) ----------

/** Lowercase alphanumerics only, whitespace collapsed (Cyrillic-safe). */
function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Equal normalized titles, or token Jaccard similarity >= 0.6. */
function titleSimilar(a: string, b: string): boolean {
  if (a === b) {
    return true;
  }
  const tokensA = new Set(a.split(' ').filter((t) => t !== ''));
  const tokensB = new Set(b.split(' ').filter((t) => t !== ''));
  if (tokensA.size === 0 || tokensB.size === 0) {
    return false;
  }
  let intersection = 0;
  for (const token of tokensA) {
    if (tokensB.has(token)) {
      intersection += 1;
    }
  }
  const union = tokensA.size + tokensB.size - intersection;
  return intersection / union >= 0.6;
}

/** Sizes within 2% of the larger value (spec: размер ±2%). */
function sizesWithinPercent(a: number, b: number): boolean {
  const max = Math.max(a, b);
  return Math.abs(a - b) <= 0.02 * (max > 0 ? max : 1);
}

function fuzzyCandidates(
  all: readonly Torrent[],
  infohash: string,
  title: string,
  sizeBytes: number,
  year: number | undefined,
): SimilarCandidate[] {
  const normTitle = normalizeTitle(title);
  const candidates: SimilarCandidate[] = [];
  for (const t of all) {
    if (t.infohash === infohash || t.deleted === true) {
      continue;
    }
    if (!titleSimilar(normTitle, normalizeTitle(t.title))) {
      continue;
    }
    if (year !== undefined && t.year !== undefined && year !== t.year) {
      continue;
    }
    if (!sizesWithinPercent(sizeBytes, t.sizeBytes)) {
      continue;
    }
    candidates.push({
      infohash: t.infohash,
      title: t.title,
      sizeBytes: t.sizeBytes,
      ...(t.year !== undefined ? { year: t.year } : {}),
    });
  }
  return candidates.sort((a, b) => (a.infohash < b.infohash ? -1 : 1));
}

// ---------- public API ----------

/**
 * Adds or merges a torrent. Same infohash merges into the existing record
 * (status 'existing'; usage/source refs update, metadata conflicts are
 * flagged, never silently overwritten). New records are checked against
 * media duplicates and fuzzy matches; the record is always created, and the
 * status tells the UI what to warn about.
 */
export async function upsertTorrent(
  store: UserDataStore,
  input: UpsertTorrentInput,
  opts: UpsertOptions = {},
): Promise<UpsertTorrentResult> {
  const db = store.database;
  const now = opts.now ?? (() => Date.now());
  const infohash = normalizeInfohash(input.infohash);
  assertValidSizeBytes(input.sizeBytes);
  assertValidFileIndex(input.fileIndex);
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  if (title === '') {
    throw new UserDataError('INVALID_INPUT', 'torrent title is required');
  }
  if (
    input.source !== undefined &&
    (typeof input.source.sourceId !== 'string' ||
      input.source.sourceId.trim() === '')
  ) {
    throw new UserDataError('INVALID_INPUT', 'source requires a sourceId');
  }
  const ts = now();

  // ---- read phase ----
  const existing = await getTorrent(db, infohash);
  const isLive = existing !== undefined && existing.deleted !== true;
  const isRevive = existing !== undefined && existing.deleted === true;
  const isNew = existing === undefined;

  const media = input.media;
  let sameLink: TorrentMediaLink | undefined;
  let conflictLinks: TorrentMediaLink[] = [];
  let candidates: SimilarCandidate[] = [];
  if (media !== undefined) {
    sameLink = await getLink(db, [
      infohash,
      media.mediaType,
      media.tmdbId,
      media.season,
      media.episode,
    ]);
    if (isNew || isRevive) {
      const allLinks = await getAll<TorrentMediaLink>(db, 'torrentMediaLinks');
      conflictLinks = allLinks.filter(
        (l) =>
          l.deleted !== true &&
          l.infohash !== infohash &&
          l.mediaType === media.mediaType &&
          l.tmdbId === media.tmdbId &&
          l.season === media.season &&
          l.episode === media.episode,
      );
    }
  }
  if (isNew || isRevive) {
    const all = await getAll<Torrent>(db, 'torrents');
    candidates = fuzzyCandidates(all, infohash, title, input.sizeBytes, input.year);
  }

  // ---- build the record + status ----
  let torrent: Torrent;
  let intent: 'add' | 'update';
  let revive = false;
  if (isLive && existing !== undefined) {
    // Metadata conflict: different title/sizeBytes/category for the same
    // infohash -> keep original fields, flag the conflict (UI confirms).
    const conflict =
      existing.title !== title ||
      existing.sizeBytes !== input.sizeBytes ||
      (input.category !== undefined &&
        existing.category !== undefined &&
        existing.category !== input.category);
    torrent = conflict
      ? { ...existing, lastUsedAt: ts, metadataConflict: true }
      : {
          ...existing,
          lastUsedAt: ts,
          ...(input.year !== undefined ? { year: input.year } : {}),
        };
    intent = 'update';
  } else if (isRevive && existing !== undefined) {
    torrent = {
      ...existing,
      title,
      sizeBytes: input.sizeBytes,
      ...(input.category !== undefined ? { category: input.category } : {}),
      ...(input.year !== undefined ? { year: input.year } : {}),
      deleted: false,
      metadataConflict: false,
      addedAt: ts,
      lastUsedAt: ts,
    };
    intent = 'add';
    revive = true;
  } else {
    torrent = {
      infohash,
      title,
      sizeBytes: input.sizeBytes,
      ...(input.category !== undefined ? { category: input.category } : {}),
      ...(input.year !== undefined ? { year: input.year } : {}),
      addedAt: ts,
      lastUsedAt: ts,
      metadataConflict: false,
      deleted: false,
    };
    intent = 'add';
  }

  let status: UpsertStatus;
  if (isLive) {
    status = 'existing';
  } else if (conflictLinks.length > 0) {
    status = 'media_conflict';
  } else if (candidates.length > 0) {
    status = 'similar';
  } else {
    status = 'created';
  }

  // ---- media link (optional) ----
  let link: TorrentMediaLink | undefined;
  let linkIntent: 'add' | 'update' | undefined;
  // Re-linking a tombstoned row is a revival (rule 11): the op carries the
  // OBSERVED tombstone seq in baseSeq (stampQueueOrders never rebases it).
  const linkRevive = sameLink !== undefined && sameLink.deleted === true;
  if (media !== undefined) {
    if (sameLink !== undefined && sameLink.deleted !== true) {
      link = {
        ...sameLink,
        ...(input.fileIndex !== undefined
          ? { fileIndex: input.fileIndex }
          : {}),
        preferred: input.preferred ?? sameLink.preferred,
      };
      linkIntent = 'update';
    } else {
      link = {
        infohash,
        mediaType: media.mediaType,
        tmdbId: media.tmdbId,
        season: media.season,
        episode: media.episode,
        ...(input.fileIndex !== undefined
          ? { fileIndex: input.fileIndex }
          : {}),
        preferred: input.preferred ?? false,
        addedAt: ts,
        deleted: false,
      };
      linkIntent = 'add';
    }
  }

  // ---- device-local source reference (never synced) ----
  // torrentSources keyPath is [sourceId, infohash, fileIndex]; fileIndex is
  // part of the key, so it defaults to 0 when the caller does not provide one.
  const sourceRow =
    input.source !== undefined
      ? {
          sourceId: input.source.sourceId,
          infohash,
          fileIndex: input.fileIndex ?? 0,
        }
      : undefined;

  // ---- outbox ops ----
  // Revival binding (rule 11): the revive op carries the seq of the
  // OBSERVED tombstone in baseSeq; the server applies the revival only
  // when that tombstone is still current (else STALE_REVIVAL). Revivals
  // never rebase (rule 13 exception) - the binding is stamped once here.
  const ops: OutboxOp[] = [
    {
      opId: randomId(),
      entity: 'torrent',
      entityKey: infohash,
      fields: { ...torrent },
      intent,
      ...(revive ? { revive: true } : {}),
      ...(revive && existing !== undefined && existing.seq !== undefined
        ? { baseSeq: existing.seq }
        : {}),
      createdAt: ts,
    },
  ];
  if (link !== undefined && linkIntent !== undefined) {
    ops.push({
      opId: randomId(),
      entity: 'torrentMediaLinks',
      entityKey: linkKey(link),
      fields: { ...link },
      intent: linkIntent,
      ...(linkRevive ? { revive: true } : {}),
      ...(linkRevive && sameLink !== undefined && sameLink.seq !== undefined
        ? { baseSeq: sameLink.seq }
        : {}),
      createdAt: ts,
    });
  }

  const tx = db.db.transaction(
    ['torrents', 'torrentMediaLinks', 'torrentSources', 'outbox', 'meta'],
    'readwrite',
  );
  tx.objectStore('torrents').put(torrent);
  if (link !== undefined) {
    tx.objectStore('torrentMediaLinks').put(link);
  }
  if (sourceRow !== undefined) {
    tx.objectStore('torrentSources').put(sourceRow);
  }
  stampQueueOrders(tx, ops);
  await txDone(tx);

  return { status, torrent, existingLinks: conflictLinks, candidates };
}

/**
 * Removes a torrent from the library: tombstones the record and all its
 * live media links in one transaction, and queues tombstone ops for sync.
 * torrentSources refs are device-local availability data and stay (a revive
 * reuses them); TorrServer itself is untouched (spec: separate action).
 * Idempotent: removing an already-tombstoned record is a no-op.
 */
export async function removeTorrent(
  store: UserDataStore,
  infohashInput: string,
  opts: UpsertOptions = {},
): Promise<void> {
  const db = store.database;
  const now = opts.now ?? (() => Date.now());
  const infohash = normalizeInfohash(infohashInput);
  const existing = await getTorrent(db, infohash);
  if (existing === undefined) {
    throw new UserDataError('INVALID_INPUT', 'torrent not found');
  }
  if (existing.deleted === true) {
    return; // idempotent
  }
  const ts = now();

  const allLinks = await getAll<TorrentMediaLink>(db, 'torrentMediaLinks');
  const links = allLinks.filter(
    (l) => l.infohash === infohash && l.deleted !== true,
  );

  const tombstoned: Torrent = { ...existing, deleted: true };
  const ops: OutboxOp[] = [
    {
      opId: randomId(),
      entity: 'torrent',
      entityKey: infohash,
      fields: { ...tombstoned },
      deleted: true,
      createdAt: ts,
    },
  ];
  for (const l of links) {
    ops.push({
      opId: randomId(),
      entity: 'torrentMediaLinks',
      entityKey: linkKey(l),
      fields: { ...l, deleted: true },
      deleted: true,
      createdAt: ts,
    });
  }

  const tx = db.db.transaction(
    ['torrents', 'torrentMediaLinks', 'outbox', 'meta'],
    'readwrite',
  );
  tx.objectStore('torrents').put(tombstoned);
  const linksStore = tx.objectStore('torrentMediaLinks');
  for (const l of links) {
    linksStore.put({ ...l, deleted: true });
  }
  stampQueueOrders(tx, ops);
  await txDone(tx);
}