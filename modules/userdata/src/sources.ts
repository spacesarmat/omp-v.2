/**
 * Device-local torrent source availability (plan 2, task 2.7).
 *
 * Spec: docs/knowledge/06-Backend/User Data and Sync.md — torrentSources
 * (sourceId, infohash, fileIndex, availability) never leave the device:
 * they are NOT queued in the outbox and NOT included in exports (the export
 * allowlist already excludes the store; this module additionally never
 * writes outbox ops). Removing a source deletes all of its rows (the app
 * layer calls this when a TorrServer/source is unpaired or removed).
 */

import { normalizeInfohash } from './dedupe.js';
import { UserDataError } from './errors.js';
import type { UserDataStore } from './store.js';

export interface TorrentSourceRow {
  sourceId: string;
  infohash: string;
  fileIndex: number;
  /** Free-form availability label (e.g. 'present' / 'missing'). */
  availability?: string;
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
    tx.onerror = () => reject(tx.error ?? new Error('transaction error'));
  });
}

function assertValidSource(input: {
  sourceId: string;
  infohash: string;
  fileIndex: number;
}): void {
  if (typeof input.sourceId !== 'string' || input.sourceId.trim() === '') {
    throw new UserDataError('INVALID_INPUT', 'sourceId is required');
  }
  normalizeInfohash(input.infohash); // throws INVALID_INPUT when invalid
  if (!Number.isInteger(input.fileIndex) || input.fileIndex < 0) {
    throw new UserDataError(
      'INVALID_INPUT',
      'fileIndex must be an integer >= 0',
    );
  }
}

/**
 * Creates or updates one availability row. The key is
 * (sourceId, infohash, fileIndex), so re-writing the same key updates the
 * row in place. No outbox op is ever queued (device-local, spec).
 */
export async function upsertSource(
  store: UserDataStore,
  input: TorrentSourceRow,
): Promise<TorrentSourceRow> {
  assertValidSource(input);
  const db = store.database;
  const row: TorrentSourceRow = {
    sourceId: input.sourceId.trim(),
    infohash: normalizeInfohash(input.infohash),
    fileIndex: input.fileIndex,
    ...(input.availability !== undefined
      ? { availability: input.availability }
      : {}),
  };
  const tx = db.db.transaction('torrentSources', 'readwrite');
  tx.objectStore('torrentSources').put(row);
  await txDone(tx);
  return row;
}

/** Lists availability rows; with sourceId only that source's rows are returned. */
export async function listSources(
  store: UserDataStore,
  sourceId?: string,
): Promise<TorrentSourceRow[]> {
  const db = store.database;
  const tx = db.db.transaction('torrentSources', 'readonly');
  const request = tx.objectStore('torrentSources').getAll();
  const rows = await new Promise<TorrentSourceRow[]>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result as TorrentSourceRow[]);
    request.onerror = () => reject(request.error);
  });
  await txDone(tx);
  if (sourceId === undefined) {
    return rows;
  }
  const trimmed = sourceId.trim();
  return rows.filter((r) => r.sourceId === trimmed);
}

/**
 * Removes a source and ALL of its availability rows in one transaction
 * (cascade per task 2.7). Torrents and media links are untouched; no
 * outbox ops are queued (device-local, spec). Idempotent for unknown ids.
 */
export async function removeSource(
  store: UserDataStore,
  sourceId: string,
): Promise<void> {
  if (typeof sourceId !== 'string' || sourceId.trim() === '') {
    throw new UserDataError('INVALID_INPUT', 'sourceId is required');
  }
  const db = store.database;
  const trimmed = sourceId.trim();
  const rows = await listSources(store, trimmed);

  const tx = db.db.transaction('torrentSources', 'readwrite');
  const objectStore = tx.objectStore('torrentSources');
  for (const row of rows) {
    objectStore.delete([row.sourceId, row.infohash, row.fileIndex]);
  }
  await txDone(tx);
}
