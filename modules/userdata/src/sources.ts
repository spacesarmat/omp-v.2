/**
 * Device-local torrent source availability (plan 2, task 2.7).
 *
 * Spec: docs/knowledge/06-Backend/User Data and Sync.md - torrentSources
 * (sourceId, infohash, fileIndex, availability) never leave the device:
 * they are NOT queued in the outbox and NOT included in exports (the export
 * allowlist already excludes the store; this module additionally never
 * writes outbox ops). Removing a source deletes all of its rows (the app
 * layer calls this when a TorrServer/source is unpaired or removed).
 */

import { normalizeInfohash } from './dedupe.js';
import { UserDataError } from './errors.js';
import type { UserDataStore } from './store.js';
import { storageOf } from './storage/context.js';

export interface TorrentSourceRow {
  sourceId: string;
  infohash: string;
  fileIndex: number;
  /** Free-form availability label (e.g. 'present' / 'missing'). */
  availability?: string;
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
  const row: TorrentSourceRow = {
    sourceId: input.sourceId.trim(),
    infohash: normalizeInfohash(input.infohash),
    fileIndex: input.fileIndex,
    ...(input.availability !== undefined
      ? { availability: input.availability }
      : {}),
  };
  await storageOf(store).transaction('torrentSources', 'readwrite', (tx) =>
    tx.put('torrentSources', row),
  );
  return row;
}

/** Lists availability rows; with sourceId only that source's rows are returned. */
export async function listSources(
  store: UserDataStore,
  sourceId?: string,
): Promise<TorrentSourceRow[]> {
  const rows = await storageOf(store).transaction(
    'torrentSources',
    'readonly',
    (tx) => tx.getAll<TorrentSourceRow>('torrentSources'),
  );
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
  const trimmed = sourceId.trim();
  await storageOf(store).transaction(
    'torrentSources',
    'readwrite',
    async (tx) => {
      const rows = await tx.getAll<TorrentSourceRow>('torrentSources');
      for (const row of rows) {
        if (row.sourceId === trimmed) {
          await tx.delete('torrentSources', [
            row.sourceId,
            row.infohash,
            row.fileIndex,
          ]);
        }
      }
    },
  );
}
