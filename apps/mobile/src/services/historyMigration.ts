// WP5: one-time import of the legacy AsyncStorage watch history
// (`omp.history.v1`) into the device-local SQLite container.
//
// The old parser is preserved: corrupted entries are skipped, duplicate keys
// collapse to the first occurrence (the newest), and the list is capped at 30.
// A failed/untrusted preload read never imports and never deletes the old key:
// the facade retries through AppStorage.retryRead and only after a successful
// SQLite commit removes `omp.history.v1`. Logs are tag-only (no titles, ids or
// other personal data).

import type { HistoryEvent, UserDataStore } from '@omp/userdata';
import { importLocalHistory, putLocalMediaMeta } from '@omp/userdata';
import type { AppStorage } from '../data/app-storage';
import type { StorageLike } from './backendAuth';
import { errorTag } from './errorTag';

export interface LegacyHistoryRecord {
  key: string;
  kind: 'movie' | 'tv';
  id: number;
  title: string;
  poster: string | null;
  year: string;
  rating: string;
  /** Epoch ms of the last successful handoff. */
  watchedAt: number;
}

export const LEGACY_HISTORY_KEY = 'omp.history.v1';
export const LEGACY_HISTORY_LIMIT = 30;

export interface MigrateLegacyHistoryOptions {
  store: UserDataStore;
  storage: StorageLike;
  deviceName?: string;
  /** Durable delete of the old key; called only after a successful commit. */
  deleteLegacyKey?: () => Promise<void>;
  now?: () => number;
}

export interface MigrateLegacyHistoryResult {
  status: 'migrated' | 'already' | 'pending';
  count: number;
}

function warnFailure(context: string, error?: unknown): void {
  console.warn('[omp] history migration ' + context + ':', errorTag(error));
}

function isHistoryRecord(value: unknown): value is LegacyHistoryRecord {
  if (typeof value !== 'object' || value === null) return false;
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.key === 'string' &&
    rec.key !== '' &&
    (rec.kind === 'movie' || rec.kind === 'tv') &&
    Number.isSafeInteger(rec.id) &&
    typeof rec.title === 'string' &&
    (typeof rec.poster === 'string' || rec.poster === null) &&
    typeof rec.year === 'string' &&
    typeof rec.rating === 'string' &&
    typeof rec.watchedAt === 'number' &&
    Number.isFinite(rec.watchedAt)
  );
}

/**
 * Defensive legacy parse: corrupt JSON becomes empty, invalid entries are
 * skipped, duplicate keys collapse to the first occurrence, cap 30.
 */
export function parseLegacyHistory(raw: string | null): LegacyHistoryRecord[] {
  if (raw === null || raw === '') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    warnFailure('parse failed', error);
    return [];
  }
  if (!Array.isArray(parsed)) {
    warnFailure('parse: bad payload');
    return [];
  }
  const seen = new Set<string>();
  const records: LegacyHistoryRecord[] = [];
  for (const entry of parsed) {
    if (!isHistoryRecord(entry) || seen.has(entry.key)) continue;
    seen.add(entry.key);
    records.push({
      key: entry.key,
      kind: entry.kind,
      id: entry.id,
      title: entry.title,
      poster: entry.poster,
      year: entry.year,
      rating: entry.rating,
      watchedAt: entry.watchedAt,
    });
  }
  return records.slice(0, LEGACY_HISTORY_LIMIT);
}

function readTrustedRaw(
  storage: StorageLike,
): { trusted: true; raw: string | null } | { trusted: false } {
  // A failed preload returns null without proof that the key is empty.
  if ((storage as AppStorage).preFailures?.(LEGACY_HISTORY_KEY) === true) {
    return { trusted: false };
  }
  try {
    return { trusted: true, raw: storage.getItem(LEGACY_HISTORY_KEY) };
  } catch (error) {
    warnFailure('read failed', error);
    return { trusted: false };
  }
}

/**
 * Imports the legacy key into the local SQLite container in one transaction.
 * Returns `pending` when the old key cannot be read safely; the old key stays
 * in place in every case until the SQLite commit succeeded.
 */
export interface AccountLegacyHistoryOptions {
  store: UserDataStore;
  profileId: string;
  storage: StorageLike;
  deviceName?: string;
  deleteLegacyKey?: () => Promise<void>;
  now?: () => number;
}

/**
 * Imports the legacy key into an account profile: creates synced history events
 * with outbox uploads, leaves existing progress untouched, and only deletes
 * the old key after all events committed. Re-running after a failed key delete
 * skips events that were already imported.
 */
export async function importLegacyHistoryForAccount(
  options: AccountLegacyHistoryOptions,
): Promise<MigrateLegacyHistoryResult> {
  const trusted = readTrustedRaw(options.storage);
  if (!trusted.trusted) {
    return { status: 'pending', count: 0 };
  }
  const records = parseLegacyHistory(trusted.raw);
  let count = 0;
  if (records.length > 0) {
    const deviceId = await options.store.ensureDeviceId();
    const existingPage = await options.store.listHistory(
      0,
      Number.MAX_SAFE_INTEGER,
      { profileId: options.profileId },
    );
    const existing = existingPage.events.filter((row) => row.deleted !== true);
    for (const record of records) {
      const already = existing.some(
        (row) =>
          row.mediaType === record.kind &&
          row.tmdbId === record.id &&
          row.startedAt === record.watchedAt,
      );
      if (!already) {
        const event: HistoryEvent = {
          eventId: options.store.nextEntityId(),
          profileId: options.profileId,
          mediaType: record.kind,
          tmdbId: record.id,
          season: 0,
          episode: 0,
          positionMs: 0,
          durationMs: 0,
          completed: false,
          startedAt: record.watchedAt,
          endedAt: record.watchedAt,
          deviceId,
          ...(options.deviceName !== undefined
            ? { deviceName: options.deviceName }
            : {}),
          deleted: false,
        };
        await options.store.addHistory(event);
        existing.push(event);
        count += 1;
      }
      const hasNewer = existing.some(
        (row) =>
          row.mediaType === record.kind &&
          row.tmdbId === record.id &&
          row.startedAt > record.watchedAt,
      );
      if (!hasNewer) {
        await putLocalMediaMeta(options.store, {
          mediaType: record.kind,
          tmdbId: record.id,
          title: record.title,
          poster: record.poster,
          year: record.year,
          rating: record.rating,
          watchedAt: record.watchedAt,
        });
      }
    }
  }
  const removeItemAsync = options.storage.removeItemAsync;
  const deleteLegacyKey =
    options.deleteLegacyKey ??
    (removeItemAsync !== undefined
      ? () => removeItemAsync.call(options.storage, LEGACY_HISTORY_KEY)
      : undefined);
  if (trusted.raw !== null && deleteLegacyKey !== undefined) {
    try {
      await deleteLegacyKey();
    } catch (error) {
      warnFailure('delete legacy key failed', error);
    }
  }
  return { status: count > 0 ? 'migrated' : 'already', count };
}

export async function migrateLegacyHistory(
  options: MigrateLegacyHistoryOptions,
): Promise<MigrateLegacyHistoryResult> {
  const trusted = readTrustedRaw(options.storage);
  if (!trusted.trusted) {
    return { status: 'pending', count: 0 };
  }
  const records = parseLegacyHistory(trusted.raw);
  const result = await importLocalHistory(options.store, {
    records: records.map((record) => ({
      mediaType: record.kind,
      tmdbId: record.id,
      title: record.title,
      poster: record.poster,
      year: record.year,
      rating: record.rating,
      watchedAt: record.watchedAt,
    })),
    ...(options.deviceName !== undefined
      ? { deviceName: options.deviceName }
      : {}),
    now: options.now !== undefined ? options.now() : Date.now(),
  });
  const removeItemAsync = options.storage.removeItemAsync;
  const deleteLegacyKey =
    options.deleteLegacyKey ??
    (removeItemAsync !== undefined
      ? () => removeItemAsync.call(options.storage, LEGACY_HISTORY_KEY)
      : undefined);
  if (trusted.raw !== null && deleteLegacyKey !== undefined) {
    try {
      await deleteLegacyKey();
    } catch (error) {
      // The SQLite commit and marker are durable; the next start retries the
      // delete because the import is already marked complete.
      warnFailure('delete legacy key failed', error);
    }
  }
  return {
    status: result.migrated ? 'migrated' : 'already',
    count: result.count,
  };
}
