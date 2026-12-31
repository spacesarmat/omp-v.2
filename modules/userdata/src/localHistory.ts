/**
 * Local mobile history helpers (WP5).
 *
 * The mobile app keeps its pre-userdata watch history in AsyncStorage under
 * `omp.history.v1`. WP5 imports those records once into the device-local
 * SQLite container `omp-userdata-local` in ONE transaction and writes no
 * outbox ops (the local container is never synchronized). The same module
 * provides the local-only write/tombstone operations used by the «Продолжить»
 * and «Моё» facade before WP6 transfers data into an account container.
 *
 * Mapping (ADR-030 Final Amendment 2):
 * - profiles: reuse the first live personal profile, or create «Мой профиль»
 *   with a client UUID and point active/default meta at it;
 * - history: one event per record, season/episode 0, zero position/duration,
 *   deviceId from meta, optional canonical deviceName, deleted: false;
 * - progress: one zero-duration marker per record (hidden by
 *   listContinueWatching);
 * - watchlist: create status='watching' only when no live row or tombstone
 *   exists; existing live rows and tombstones are never changed;
 * - mediaMeta: device-local display cache (title/poster/year/rating);
 * - meta.localHistoryMigrationV1: { version: 1, migratedAt, count } written
 *   in the same transaction; a second import is a no-op.
 */

import { UserDataError } from './errors.js';
import {
  ACTIVE_PROFILE_META_KEY,
  FIRST_PROFILE_NAME,
} from './profiles.js';
import { storageOf } from './storage/context.js';
import type { StorageKey, StorageTransaction } from './storage/types.js';
import { DEFAULT_PROFILE_META_KEY, stampQueueOrders } from './storage/txHelpers.js';
import type { UserDataStore } from './store.js';
import {
  type HistoryEvent,
  type MediaMeta,
  type MediaType,
  type OutboxOp,
  type Profile,
  type Progress,
  type WatchlistItem,
} from './types.js';

export const LOCAL_HISTORY_MIGRATION_META_KEY = 'localHistoryMigrationV1';
export const ACCOUNT_HISTORY_MIGRATION_META_PREFIX =
  'localHistoryAccountMigrationV1:';
const DEVICE_ID_META_KEY = 'deviceId';
export const LOCAL_HISTORY_VIEW_LIMIT = 30;

export interface LocalHistoryImportRecord {
  mediaType: MediaType;
  tmdbId: number;
  title: string;
  poster: string | null;
  year: string;
  rating: string;
  watchedAt: number;
}

export interface LocalHistoryImportInput {
  records: readonly LocalHistoryImportRecord[];
  deviceName?: string;
  /** Epoch-ms used for the marker and local profile creation. */
  now?: number;
}

export interface LocalHistoryImportResult {
  migrated: boolean;
  count: number;
}

export interface LocalHistoryWriteInput {
  mediaType: MediaType;
  tmdbId: number;
  title: string;
  poster: string | null;
  year: string;
  rating: string;
  watchedAt?: number;
}

export interface LocalHistoryViewRecord {
  key: string;
  kind: MediaType;
  id: number;
  title: string;
  poster: string | null;
  year: string;
  rating: string;
  watchedAt: number;
}

function isMediaType(value: unknown): value is MediaType {
  return value === 'movie' || value === 'tv';
}

function isFiniteTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function validateRecord(
  record: Pick<LocalHistoryImportRecord, 'mediaType' | 'tmdbId' | 'watchedAt'>,
): void {
  if (!isMediaType(record.mediaType)) {
    throw new UserDataError('INVALID_INPUT', 'local history mediaType must be movie or tv');
  }
  if (!Number.isSafeInteger(record.tmdbId)) {
    throw new UserDataError('INVALID_INPUT', 'local history tmdbId must be an integer');
  }
  if (!isFiniteTimestamp(record.watchedAt)) {
    throw new UserDataError('INVALID_INPUT', 'local history watchedAt must be a finite number');
  }
}

/** Optional device label: trim/NFC, 1..100 runes, no control characters. */
function normalizeDeviceName(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().normalize('NFC');
  if (normalized === '') return undefined;
  for (let i = 0; i < normalized.length; i += 1) {
    const code = normalized.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return undefined;
  }
  if (Array.from(normalized).length > 100) return undefined;
  return normalized;
}

async function readLiveProfilesInTx(tx: StorageTransaction): Promise<Profile[]> {
  const profiles = await tx.getAll<Profile>('profiles');
  return profiles
    .filter((profile) => profile.deleted !== true)
    .sort(
      (a, b) =>
        a.createdAt - b.createdAt ||
        (a.profileId < b.profileId ? -1 : a.profileId > b.profileId ? 1 : 0),
    );
}

async function ensureLocalProfileInTx(
  tx: StorageTransaction,
  store: UserDataStore,
  now: number,
): Promise<Profile> {
  const existing = (await readLiveProfilesInTx(tx))[0];
  if (existing !== undefined) {
    const activeRow = await tx.get<{ key: string; value?: unknown }>(
      'meta',
      ACTIVE_PROFILE_META_KEY,
    );
    if (typeof activeRow?.value !== 'string') {
      await tx.put('meta', {
        key: ACTIVE_PROFILE_META_KEY,
        value: existing.profileId,
      });
    }
    const defaultRow = await tx.get<{ key: string; value?: unknown }>(
      'meta',
      DEFAULT_PROFILE_META_KEY,
    );
    if (typeof defaultRow?.value !== 'string') {
      await tx.put('meta', {
        key: DEFAULT_PROFILE_META_KEY,
        value: existing.profileId,
      });
    }
    return existing;
  }
  const profile: Profile = {
    profileId: store.nextEntityId(),
    kind: 'adult',
    name: FIRST_PROFILE_NAME,
    familyVisible: true,
    deleted: false,
    createdAt: now,
    updatedAt: now,
  };
  await tx.put('profiles', profile);
  await tx.put('meta', {
    key: ACTIVE_PROFILE_META_KEY,
    value: profile.profileId,
  });
  await tx.put('meta', {
    key: DEFAULT_PROFILE_META_KEY,
    value: profile.profileId,
  });
  return profile;
}

async function ensureDeviceIdInTx(
  tx: StorageTransaction,
  store: UserDataStore,
): Promise<string> {
  const row = await tx.get<{ key: string; value?: unknown }>(
    'meta',
    DEVICE_ID_META_KEY,
  );
  if (typeof row?.value === 'string' && row.value !== '') {
    return row.value;
  }
  const deviceId = store.nextEntityId();
  await tx.put('meta', { key: DEVICE_ID_META_KEY, value: deviceId });
  return deviceId;
}

async function readLocalProfileInTx(
  tx: StorageTransaction,
): Promise<Profile | undefined> {
  return (await readLiveProfilesInTx(tx))[0];
}

function toMediaMeta(record: LocalHistoryImportRecord | LocalHistoryWriteInput): MediaMeta {
  return {
    mediaType: record.mediaType,
    tmdbId: record.tmdbId,
    title: record.title,
    poster: record.poster,
    year: record.year,
    rating: record.rating,
  };
}

async function putWatchingIfAbsent(
  tx: StorageTransaction,
  profileId: string,
  mediaType: MediaType,
  tmdbId: number,
  at: number,
): Promise<void> {
  const key: StorageKey = [profileId, mediaType, tmdbId];
  if ((await tx.get<WatchlistItem>('watchlist', key)) !== undefined) return;
  const watchlist: WatchlistItem = {
    profileId,
    mediaType,
    tmdbId,
    addedAt: at,
    status: 'watching',
    updatedAt: at,
    deleted: false,
  };
  await tx.put('watchlist', watchlist);
}

/**
 * Imports legacy `omp.history.v1` records into one account profile in ONE
 * transaction: creates synced history events with outbox upload operations,
 * leaves existing progress untouched, updates mediaMeta only when no newer
 * event exists, and records a durable per-profile marker so a failed legacy
 * key delete can never re-import watches that were cleared later.
 */
export async function importLocalHistoryForAccount(
  store: UserDataStore,
  input: LocalHistoryImportInput & { profileId: string },
): Promise<LocalHistoryImportResult> {
  const storage = storageOf(store);
  const now = input.now ?? Date.now();
  const deviceName = normalizeDeviceName(input.deviceName);
  const markerKey = ACCOUNT_HISTORY_MIGRATION_META_PREFIX + input.profileId;
  for (const record of input.records) validateRecord(record);

  return storage.transaction(
    [
      'profiles',
      'history',
      'outbox',
      'watchlist',
      'mediaMeta',
      'meta',
    ],
    'readwrite',
    async (tx) => {
      const marker = await tx.get<{ key: string; value?: unknown }>(
        'meta',
        markerKey,
      );
      if (marker !== undefined) {
        const value = marker.value as { count?: unknown } | undefined;
        return {
          migrated: false,
          count:
            typeof value?.count === 'number' && Number.isFinite(value.count)
              ? value.count
              : 0,
        };
      }
      const profile = await tx.get<Profile>('profiles', input.profileId);
      if (profile === undefined || profile.deleted === true) {
        throw new UserDataError(
          'INVALID_INPUT',
          'account history profile is missing',
        );
      }
      const deviceId = await ensureDeviceIdInTx(tx, store);
      const existingLive = (
        await tx.getAllByIndex<HistoryEvent>(
          'history',
          'byProfile',
          input.profileId,
        )
      ).filter((row) => row.deleted !== true);
      const newestAt = new Map<string, number>();
      for (const row of existingLive) {
        const mediaKey = `${row.mediaType}:${String(row.tmdbId)}`;
        const previous = newestAt.get(mediaKey);
        if (previous === undefined || row.startedAt > previous) {
          newestAt.set(mediaKey, row.startedAt);
        }
      }
      const epoch =
        typeof profile.dataEpoch === 'string' ? profile.dataEpoch : undefined;
      const ops: OutboxOp[] = [];
      let count = 0;
      for (const record of input.records) {
        const already = existingLive.some(
          (row) =>
            row.mediaType === record.mediaType &&
            row.tmdbId === record.tmdbId &&
            row.startedAt === record.watchedAt,
        );
        if (!already) {
          const live: HistoryEvent = {
            eventId: store.nextEntityId(),
            profileId: input.profileId,
            mediaType: record.mediaType,
            tmdbId: record.tmdbId,
            season: 0,
            episode: 0,
            positionMs: 0,
            durationMs: 0,
            completed: false,
            startedAt: record.watchedAt,
            endedAt: record.watchedAt,
            deviceId,
            ...(deviceName !== undefined ? { deviceName } : {}),
            deleted: false,
          };
          const stamped: HistoryEvent =
            epoch !== undefined ? { ...live, dataEpoch: epoch } : live;
          await tx.put('history', stamped);
          existingLive.push(stamped);
          ops.push({
            opId: store.nextEntityId(),
            entity: 'history',
            entityKey: live.eventId,
            fields: { ...stamped },
            ...(epoch !== undefined ? { profileDataEpoch: epoch } : {}),
            createdAt: now,
          });
          count += 1;
        }
        const mediaKey = `${record.mediaType}:${String(record.tmdbId)}`;
        const previous = newestAt.get(mediaKey);
        const missingEqualMeta =
          previous === record.watchedAt &&
          (await tx.get<MediaMeta>('mediaMeta', [
            record.mediaType,
            record.tmdbId,
          ])) === undefined;
        if (
          previous === undefined ||
          previous < record.watchedAt ||
          missingEqualMeta
        ) {
          if (previous === undefined || previous < record.watchedAt) {
            newestAt.set(mediaKey, record.watchedAt);
          }
          await tx.put('mediaMeta', toMediaMeta(record));
        }
      }
      await stampQueueOrders(tx, ops);
      await tx.put('meta', {
        key: markerKey,
        value: {
          version: 1,
          profileId: input.profileId,
          migratedAt: now,
          count: input.records.length,
        },
      });
      return { migrated: true, count };
    },
  );
}

/**
 * Imports legacy `omp.history.v1` records into the local container in one
 * transaction. Writes no outbox ops. A second call is a no-op (returns the
 * recorded count). Any failure rolls back the whole import, including the
 * marker, so a retry is safe.
 */
export async function importLocalHistory(
  store: UserDataStore,
  input: LocalHistoryImportInput,
): Promise<LocalHistoryImportResult> {
  const storage = storageOf(store);
  const now = input.now ?? Date.now();
  const deviceName = normalizeDeviceName(input.deviceName);
  for (const record of input.records) validateRecord(record);

  return storage.transaction(
    ['profiles', 'history', 'progress', 'watchlist', 'mediaMeta', 'meta'],
    'readwrite',
    async (tx) => {
      const marker = await tx.get<{ key: string; value?: unknown }>(
        'meta',
        LOCAL_HISTORY_MIGRATION_META_KEY,
      );
      if (marker !== undefined) {
        const value = marker.value as { count?: unknown } | undefined;
        return {
          migrated: false,
          count:
            typeof value?.count === 'number' && Number.isFinite(value.count)
              ? value.count
              : 0,
        };
      }
      const profile = await ensureLocalProfileInTx(tx, store, now);
      const deviceId = await ensureDeviceIdInTx(tx, store);
      const existingLive = (
        await tx.getAllByIndex<HistoryEvent>('history', 'byProfile', profile.profileId)
      ).filter((row) => row.deleted !== true);
      const newestLocalAt = new Map<string, number>();
      for (const row of existingLive) {
        const mediaKey = `${row.mediaType}:${String(row.tmdbId)}`;
        const previous = newestLocalAt.get(mediaKey);
        if (previous === undefined || row.startedAt > previous) {
          newestLocalAt.set(mediaKey, row.startedAt);
        }
      }

      for (const record of input.records) {
        const event: HistoryEvent = {
          eventId: store.nextEntityId(),
          profileId: profile.profileId,
          mediaType: record.mediaType,
          tmdbId: record.tmdbId,
          season: 0,
          episode: 0,
          positionMs: 0,
          durationMs: 0,
          completed: false,
          startedAt: record.watchedAt,
          endedAt: record.watchedAt,
          deviceId,
          ...(deviceName !== undefined ? { deviceName } : {}),
          deleted: false,
        };
        await tx.put('history', event);

        const progress: Progress = {
          profileId: profile.profileId,
          mediaType: record.mediaType,
          tmdbId: record.tmdbId,
          season: 0,
          episode: 0,
          positionMs: 0,
          durationMs: 0,
          completed: false,
          updatedAt: record.watchedAt,
          deleted: false,
        };
        await tx.put('progress', progress);

        await putWatchingIfAbsent(
          tx,
          profile.profileId,
          record.mediaType,
          record.tmdbId,
          record.watchedAt,
        );
        const mediaKey = `${record.mediaType}:${String(record.tmdbId)}`;
        const newerLocalAt = newestLocalAt.get(mediaKey);
        if (newerLocalAt === undefined || newerLocalAt < record.watchedAt) {
          await tx.put('mediaMeta', toMediaMeta(record));
        }
      }

      await tx.put('meta', {
        key: LOCAL_HISTORY_MIGRATION_META_KEY,
        value: {
          version: 1,
          migratedAt: now,
          count: input.records.length,
        },
      });
      return { migrated: true, count: input.records.length };
    },
  );
}

/**
 * Appends one local history event (new handoff) and its zero progress marker,
 * display metadata, and a 'watching' watchlist row when absent. No outbox op.
 */
export async function recordLocalHistory(
  store: UserDataStore,
  input: LocalHistoryWriteInput,
): Promise<void> {
  const storage = storageOf(store);
  const now = input.watchedAt ?? Date.now();
  validateRecord({
    mediaType: input.mediaType,
    tmdbId: input.tmdbId,
    watchedAt: now,
  });
  await storage.transaction(
    ['profiles', 'history', 'progress', 'watchlist', 'mediaMeta', 'meta'],
    'readwrite',
    async (tx) => {
      const profile = await ensureLocalProfileInTx(tx, store, now);
      const deviceId = await ensureDeviceIdInTx(tx, store);
      const event: HistoryEvent = {
        eventId: store.nextEntityId(),
        profileId: profile.profileId,
        mediaType: input.mediaType,
        tmdbId: input.tmdbId,
        season: 0,
        episode: 0,
        positionMs: 0,
        durationMs: 0,
        completed: false,
        startedAt: now,
        endedAt: now,
        deviceId,
        deleted: false,
      };
      await tx.put('history', event);

      const progressKey: StorageKey = [
        profile.profileId,
        input.mediaType,
        input.tmdbId,
        0,
        0,
      ];
      const existingProgress = await tx.get<Progress>('progress', progressKey);
      // Never overwrite real live playback progress; a zero marker or a
      // tombstone from clearHistory becomes a live zero marker.
      if (
        existingProgress === undefined ||
        existingProgress.deleted === true ||
        existingProgress.durationMs === 0
      ) {
        const progress: Progress = {
          profileId: profile.profileId,
          mediaType: input.mediaType,
          tmdbId: input.tmdbId,
          season: 0,
          episode: 0,
          positionMs: 0,
          durationMs: 0,
          completed: false,
          updatedAt: now,
          deleted: false,
        };
        await tx.put('progress', progress);
      }

      await putWatchingIfAbsent(
        tx,
        profile.profileId,
        input.mediaType,
        input.tmdbId,
        now,
      );
      await tx.put('mediaMeta', toMediaMeta(input));
    },
  );
}

function parseHistoryKey(key: string): { mediaType: MediaType; tmdbId: number } | undefined {
  if (typeof key !== 'string') return undefined;
  const separator = key.indexOf(':');
  if (separator <= 0) return undefined;
  const mediaType = key.slice(0, separator);
  const idText = key.slice(separator + 1);
  if (!isMediaType(mediaType)) return undefined;
  if (!/^-?\d+$/.test(idText)) return undefined;
  const tmdbId = Number(idText);
  if (!Number.isSafeInteger(tmdbId)) return undefined;
  return { mediaType, tmdbId };
}

/**
 * ADR-039 «×»: tombstones every live history event of one material for the
 * local profile. No outbox op is created.
 */
export async function removeLocalHistory(
  store: UserDataStore,
  key: string,
): Promise<void> {
  const parsed = parseHistoryKey(key);
  if (parsed === undefined) return;
  const storage = storageOf(store);
  await storage.transaction(
    ['profiles', 'history'],
    'readwrite',
    async (tx) => {
      const profile = await readLocalProfileInTx(tx);
      if (profile === undefined) return;
      const rows = await tx.getAllByIndex<HistoryEvent>(
        'history',
        'byProfile',
        profile.profileId,
      );
      for (const row of rows) {
        if (row.deleted === true) continue;
        if (row.mediaType !== parsed.mediaType || row.tmdbId !== parsed.tmdbId) {
          continue;
        }
        await tx.put('history', { ...row, deleted: true });
      }
    },
  );
}

/**
 * ADR-039 «Очистить историю»: tombstones every live history and progress row
 * of the local profile. No outbox op is created.
 */
export async function clearLocalHistory(store: UserDataStore): Promise<void> {
  const storage = storageOf(store);
  await storage.transaction(
    ['profiles', 'history', 'progress'],
    'readwrite',
    async (tx) => {
      const profile = await readLocalProfileInTx(tx);
      if (profile === undefined) return;
      const [historyRows, progressRows] = await Promise.all([
        tx.getAllByIndex<HistoryEvent>('history', 'byProfile', profile.profileId),
        tx.getAllByIndex<Progress>('progress', 'byProfile', profile.profileId),
      ]);
      for (const row of historyRows) {
        if (row.deleted === true) continue;
        await tx.put('history', { ...row, deleted: true });
      }
      for (const row of progressRows) {
        if (row.deleted === true) continue;
        await tx.put('progress', { ...row, deleted: true });
      }
    },
  );
}

function asDisplayText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

/**
 * Writes the device-local display cache row used by the history view. Works
 * for both the local container and an account container (mediaMeta is
 * device-local in both schemas).
 */
export async function putLocalMediaMeta(
  store: UserDataStore,
  record: LocalHistoryImportRecord | LocalHistoryWriteInput,
): Promise<void> {
  const storage = storageOf(store);
  await storage.transaction('mediaMeta', 'readwrite', (tx) =>
    tx.put('mediaMeta', toMediaMeta(record)),
  );
}

/**
 * SQLite-backed «Продолжить»/«Моё» view: newest live history event per
 * material, joined with the device-local mediaMeta display cache, limit 30.
 * Zero progress markers are not part of this view (and listContinueWatching
 * hides them as well).
 */
export async function listLocalHistory(
  store: UserDataStore,
  limit: number = LOCAL_HISTORY_VIEW_LIMIT,
  opts: { profileId?: string } = {},
): Promise<LocalHistoryViewRecord[]> {
  const max = Math.floor(limit);
  if (!(max > 0)) return [];
  const storage = storageOf(store);
  return storage.transaction(
    ['profiles', 'history', 'mediaMeta'],
    'readonly',
    async (tx) => {
      const profile =
        opts.profileId !== undefined
          ? await tx.get<Profile>('profiles', opts.profileId)
          : await readLocalProfileInTx(tx);
      if (profile === undefined || profile.deleted === true) return [];
      const rows = await tx.getAllByIndex<HistoryEvent>(
        'history',
        'byProfile',
        profile.profileId,
      );
      const live = rows
        .filter((row) => row.deleted !== true)
        .sort(
          (a, b) =>
            b.startedAt - a.startedAt ||
            (a.eventId < b.eventId ? 1 : a.eventId > b.eventId ? -1 : 0),
        );
      const seen = new Set<string>();
      const selected: HistoryEvent[] = [];
      for (const row of live) {
        const mediaKey = `${row.mediaType}:${String(row.tmdbId)}`;
        if (seen.has(mediaKey)) continue;
        seen.add(mediaKey);
        selected.push(row);
        if (selected.length >= max) break;
      }
      const result: LocalHistoryViewRecord[] = [];
      for (const row of selected) {
        const meta = await tx.get<MediaMeta>('mediaMeta', [
          row.mediaType,
          row.tmdbId,
        ]);
        result.push({
          key: `${row.mediaType}:${String(row.tmdbId)}`,
          kind: row.mediaType,
          id: row.tmdbId,
          title: typeof meta?.title === 'string' ? meta.title : '',
          poster:
            typeof meta?.poster === 'string' ? meta.poster : null,
          year: asDisplayText(meta?.year),
          rating: asDisplayText(meta?.rating),
          watchedAt: row.startedAt,
        });
      }
      return result;
    },
  );
}
