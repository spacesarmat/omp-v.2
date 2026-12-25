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
import { createUuid4, resolveCsprngSource } from './uuid.js';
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

let cachedId: (() => string) | undefined;

function randomId(): string {
  // ADR-030 D4.1/F3: shared Chromium-53-safe CSPRNG generator; the platform
  // UUID API is Chrome 92+ (absent on webOS 4.0 - live finding, ADR-033
  // slice task 5). Fail-closed: no CSPRNG -> UserDataError('INVALID_INPUT').
  if (cachedId === undefined) {
    cachedId = createUuid4({ randomSource: resolveCsprngSource() });
  }
  return cachedId();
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
      ? {
          ...existing,
          lastUsedAt: ts,
          metadataConflict: true,
          // ADR-019 amendment: save the diverging input so the confirm
          // dialog can offer keepLocal. This local-only conflict never
          // reaches the server as a divergence (the op carries the
          // PRESERVED fields), so conflictingMetadata is the durable
          // record of the pending choice; pulls preserve it alongside the
          // marker (putTorrentRevision).
          // Provenance (CodeRabbit Minor, PR #52): a purely local raise
          // (row not flagged yet) marks 'local' - THIS device raised the
          // conflict, the server never saw the divergence. An already
          // flagged row keeps its existing origin (the flag was raised
          // earlier - by the server or by an earlier local raise; the
          // invariant conflictOrigin <=> metadataConflict holds for every
          // writer/clearer).
          conflictOrigin: existing.conflictOrigin ?? 'local',
          conflictingMetadata: {
            title,
            sizeBytes: input.sizeBytes,
            ...(input.category !== undefined ? { category: input.category } : {}),
            ...(input.year !== undefined ? { year: input.year } : {}),
          },
        }
      : {
          ...existing,
          lastUsedAt: ts,
          ...(input.year !== undefined ? { year: input.year } : {}),
        };
    intent = 'update';
  } else if (isRevive && existing !== undefined) {
    // A revival starts clean: drop any pending-conflict state (the server
    // resets the flag on revival too).
    const revivable = { ...existing };
    delete revivable.conflictingMetadata;
    delete revivable.conflictOrigin;
    torrent = {
      ...revivable,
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

/**
 * The two user choices for a pending metadataConflict (ADR-019 amendment,
 * spec «Дубликаты торрентов»):
 * - `keepLocal`: the diverging (locally saved) metadata wins - it is written
 *   back to the server with an ackMetadataConflict op, which applies the
 *   confirmed metadata and clears the server-side flag;
 * - `acceptServer`: the server's preserved metadata wins - the ack op
 *   carries the (identical) server metadata and clears the flag.
 */
export type TorrentConflictResolution = 'keepLocal' | 'acceptServer';

/**
 * Resolves a pending torrent metadata conflict after the user confirmed the
 * choice in the UI (ADR-019 amendment). Clears the local pending state
 * (metadataConflict + conflictingMetadata) optimistically and queues a
 * revision-bound ack op: `ackMetadataConflict: true` + the CONFIRMED
 * metadata + `baseSeq` = the last observed row seq (rule 3). On the server a
 * stale ack (the row advanced since it was observed) conflicts instead of
 * clobbering the newer revision; the client then applies the server state
 * (the flag comes back) and the confirmation can be redone against the
 * current revision. An ack on a server row whose flag is already false is
 * inert (a plain write) - e.g. the local-only conflict path, where the
 * diverging write first raises the server-side conflict and the ack is
 * confirmed again after that.
 *
 * Throws INVALID_INPUT when the record is absent, tombstoned, carries no
 * pending conflict, or `keepLocal` is requested without a saved
 * conflictingMetadata snapshot (the divergence must be recorded to be
 * kept).
 */
export async function resolveTorrentMetadataConflict(
  store: UserDataStore,
  infohashInput: string,
  resolution: TorrentConflictResolution,
  opts: UpsertOptions = {},
): Promise<Torrent> {
  const db = store.database;
  const now = opts.now ?? (() => Date.now());
  const infohash = normalizeInfohash(infohashInput);

  // Single readwrite transaction: the re-read + validation + write are ATOMIC
  // (CodeRabbit Major, PR #52). A separate read followed by a write allowed a
  // pull tombstone committed BETWEEN them to be overwritten by the stale
  // resolution write - a resurrected live row whose later ack the server
  // rejected TOMBSTONED. The get->check->put now runs inside ONE transaction
  // with request callbacks (no awaits inside; putTorrentRevision pattern): a
  // tombstone or a flag change landing concurrently serializes against it, so
  // the write only happens while the row is still live AND flagged. Errors are
  // captured and rethrown AFTER the transaction settles (an uncaught throw in
  // a request callback would only surface as an unhandled error, not a
  // transaction abort).
  const tx = db.db.transaction(['torrents', 'outbox', 'meta'], 'readwrite');
  let failure: { error: unknown } | undefined;
  let confirmed: Torrent | undefined;
  const readRequest = tx.objectStore('torrents').get(infohash);
  readRequest.onsuccess = () => {
    try {
      const existing = readRequest.result as Torrent | undefined;
      if (existing === undefined) {
        throw new UserDataError('INVALID_INPUT', 'torrent not found');
      }
      if (existing.deleted === true) {
        throw new UserDataError('INVALID_INPUT', 'torrent is deleted; nothing to resolve');
      }
      if (existing.metadataConflict !== true) {
        throw new UserDataError('INVALID_INPUT', 'torrent has no metadata conflict to resolve');
      }

      const ts = now();
      const diverging = existing.conflictingMetadata;
      const confirmedBase = { ...existing };
      delete confirmedBase.conflictingMetadata;
      // The confirmation is resolved: the flag (and its provenance) is
      // cleared - the ack op carries neither (CodeRabbit Minor, PR #52).
      delete confirmedBase.conflictOrigin;
      let next: Torrent;
      if (resolution === 'keepLocal') {
        if (diverging === undefined) {
          throw new UserDataError(
            'INVALID_INPUT',
            'no conflicting metadata was saved for this torrent',
          );
        }
        // The confirmed record IS the diverging snapshot. category/year the
        // snapshot does not carry are inherited from the row (an omitted field
        // would be written as NULL server-side - an omission must never clear
        // stored metadata).
        next = {
          ...confirmedBase,
          title: diverging.title,
          sizeBytes: diverging.sizeBytes,
          ...(diverging.category !== undefined ? { category: diverging.category } : {}),
          ...(diverging.year !== undefined ? { year: diverging.year } : {}),
          metadataConflict: false,
          lastUsedAt: ts,
        };
      } else {
        next = { ...confirmedBase, metadataConflict: false, lastUsedAt: ts };
      }

      // Revision binding (rule 3): baseSeq = the last OBSERVED row seq
      // (stamped by the conflict response / pull). Without an observed seq the
      // op is unbound - the server applies it against the current state.
      const op: OutboxOp = {
        opId: randomId(),
        entity: 'torrent',
        entityKey: infohash,
        fields: { ...next, ackMetadataConflict: true },
        intent: 'update',
        ...(existing.seq !== undefined ? { baseSeq: existing.seq } : {}),
        createdAt: ts,
      };
      tx.objectStore('torrents').put(next);
      stampQueueOrders(tx, [op]);
      confirmed = next;
    } catch (err) {
      failure = { error: err };
    }
  };
  await txDone(tx);
  if (failure !== undefined) {
    throw failure.error;
  }
  // The success path always assigns confirmed inside the callback.
  return confirmed as Torrent;
}