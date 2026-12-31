// Watch history facade (WP5): «Продолжить»/«Моё» read and write the
// device-local SQLite container through @omp/userdata helpers. The legacy
// AsyncStorage key `omp.history.v1` is imported once at startup by
// historyMigration.ts and deleted only after the SQLite commit.
//
// The UI-facing API stays synchronous and optimistic: getHistory() returns the
// in-memory snapshot, recordWatched/removeHistory/clearHistory update it
// immediately and persist through a serialized SQLite queue. A failed write
// re-reads the snapshot from SQLite. Logs are tag-only (no personal data).
//
// Trusted preload: when the legacy key's preload read failed, the import stays
// pending. The old key is only read, never overwritten, and getHistory()
// triggers AppStorage.retryRead once at a time. Removals/clear made during the
// pending window are remembered and applied after the import commits.

import type { UserDataStore } from '@omp/userdata';
import {
  clearLocalHistory,
  listLocalHistory,
  recordLocalHistory,
  removeLocalHistory,
} from '@omp/userdata';
import type { AppStorage } from '../data/app-storage';
import type { StorageLike } from './backendAuth';
import { errorTag } from './errorTag';
import {
  LEGACY_HISTORY_KEY,
  LEGACY_HISTORY_LIMIT,
  migrateLegacyHistory,
  type MigrateLegacyHistoryOptions,
} from './historyMigration';

export interface HistoryRecord {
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

export type HistoryInput = Omit<HistoryRecord, 'watchedAt'>;

export interface HistoryInitOptions {
  storage: StorageLike;
  store: UserDataStore;
  deviceName?: string;
  /** Durable delete of the legacy key; called only after a successful commit. */
  deleteLegacyKey?: () => Promise<void>;
  now?: () => number;
}

export const STORAGE_KEY = LEGACY_HISTORY_KEY;
export const HISTORY_LIMIT = LEGACY_HISTORY_LIMIT;

let storage: StorageLike | null = null;
let store: UserDataStore | null = null;
let deviceName: string | undefined;
let deleteLegacyKey: (() => Promise<void>) | undefined;
let clock: () => number = () => Date.now();
let items: HistoryRecord[] = [];
let migrationPending = false;
let retryInFlight = false;
let retryTask: Promise<void> | undefined;
let pendingMigrationClear = false;
const pendingMigrationRemovals = new Set<string>();
let opQueue: Promise<void> = Promise.resolve();
let stateVersion = 0;
const listeners = new Set<() => void>();

function warnFailure(context: string, error?: unknown): void {
  console.warn('[omp] history ' + context + ':', errorTag(error));
}

function notifyListeners(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch (error) {
      warnFailure('listener failed', error);
    }
  }
}

async function refreshFromStore(): Promise<void> {
  if (store === null) {
    items = [];
    return;
  }
  try {
    const records = await listLocalHistory(store, HISTORY_LIMIT);
    items = records.map((record) => ({ ...record }));
  } catch (error) {
    warnFailure('load failed', error);
  }
}

function enqueueMutation(
  task: (activeStore: UserDataStore) => Promise<void>,
): void {
  const activeStore = store;
  opQueue = opQueue
    .then(async () => {
      if (activeStore === null || store !== activeStore) return;
      await task(activeStore);
    })
    .catch((error) => {
      warnFailure('mutation failed', error);
      return refreshFromStore().then(notifyListeners);
    });
}

function migrationOptions(
  activeStore: UserDataStore,
  activeStorage: StorageLike,
): MigrateLegacyHistoryOptions {
  return {
    store: activeStore,
    storage: activeStorage,
    ...(deviceName !== undefined ? { deviceName } : {}),
    ...(deleteLegacyKey !== undefined ? { deleteLegacyKey } : {}),
    now: clock,
  };
}

async function completeMigration(): Promise<void> {
  migrationPending = false;
  const version = stateVersion;
  const clear = pendingMigrationClear;
  const removals = [...pendingMigrationRemovals];
  pendingMigrationClear = false;
  pendingMigrationRemovals.clear();
  // Earlier optimistic mutations go first; the pending legacy edits then
  // apply over the freshly imported rows.
  await opQueue.catch(() => undefined);
  if (store !== null && (clear || removals.length > 0)) {
    try {
      if (clear) {
        await clearLocalHistory(store);
      } else {
        for (const key of removals) {
          await removeLocalHistory(store, key);
        }
      }
    } catch (error) {
      warnFailure('pending edits failed', error);
    }
  }
  if (stateVersion === version) {
    await refreshFromStore();
    if (stateVersion === version) {
      notifyListeners();
      return;
    }
  }
  // A newer optimistic action landed while completion was awaiting SQLite.
  // Refresh after its queued write so imported rows are not dropped from UI.
  opQueue = opQueue
    .then(async () => {
      await refreshFromStore();
      notifyListeners();
    })
    .catch((error) => {
      warnFailure('completion refresh failed', error);
    });
}

function maybeRetryMigration(): void {
  if (
    !migrationPending ||
    retryInFlight ||
    store === null ||
    storage === null
  ) {
    return;
  }
  const appStorage = storage as AppStorage;
  if (
    appStorage.preFailures !== undefined &&
    appStorage.preFailures(STORAGE_KEY) !== true
  ) {
    return; // a non-read migration failure is retried on the next start
  }
  const retryRead = appStorage.retryRead;
  if (!retryRead) return;
  retryInFlight = true;
  let readPromise: Promise<string | null>;
  try {
    readPromise = Promise.resolve(retryRead(STORAGE_KEY));
  } catch (error) {
    warnFailure('retry failed', error);
    retryInFlight = false;
    return;
  }
  const task = readPromise
    .then(async () => {
      if (store === null || storage === null) return;
      if (appStorage.preFailures?.(STORAGE_KEY) === true) {
        return; // read failed again: the saved list is still untouched
      }
      const result = await migrateLegacyHistory(migrationOptions(store, storage));
      if (result.status === 'pending') return;
      await completeMigration();
    })
    .catch((error) => {
      warnFailure('retry failed', error);
    })
    .finally(() => {
      retryInFlight = false;
      if (retryTask === task) retryTask = undefined;
    });
  retryTask = task;
}

export async function initHistory(options: HistoryInitOptions): Promise<void> {
  storage = options.storage;
  store = options.store;
  deviceName = options.deviceName;
  deleteLegacyKey = options.deleteLegacyKey;
  clock = options.now ?? (() => Date.now());
  retryInFlight = false;
  retryTask = undefined;
  migrationPending = false;
  pendingMigrationClear = false;
  pendingMigrationRemovals.clear();
  opQueue = Promise.resolve();
  stateVersion = 0;
  items = [];
  try {
    const result = await migrateLegacyHistory(migrationOptions(store, storage));
    migrationPending = result.status === 'pending';
  } catch (error) {
    warnFailure('init failed', error);
    migrationPending = true;
  }
  await refreshFromStore();
  notifyListeners();
}

export function getHistory(): HistoryRecord[] {
  maybeRetryMigration();
  return items.slice();
}

/** Record a successful handoff: newest first, one card per key, capped. */
export function recordWatched(record: HistoryInput): void {
  const watchedAt = clock();
  const nextRecord: HistoryRecord = { ...record, watchedAt };
  stateVersion += 1;
  items = [
    nextRecord,
    ...items.filter((item) => item.key !== record.key),
  ].slice(0, HISTORY_LIMIT);
  notifyListeners();
  enqueueMutation((activeStore) =>
    recordLocalHistory(activeStore, {
      mediaType: record.kind,
      tmdbId: record.id,
      title: record.title,
      poster: record.poster,
      year: record.year,
      rating: record.rating,
      watchedAt,
    }),
  );
}

/** Remove one card («×» on «Продолжить»). Unknown keys are a no-op. */
export function removeHistory(key: string): void {
  if (migrationPending) pendingMigrationRemovals.add(key);
  const exists = items.some((item) => item.key === key);
  if (!exists) return;
  stateVersion += 1;
  items = items.filter((item) => item.key !== key);
  notifyListeners();
  enqueueMutation((activeStore) => removeLocalHistory(activeStore, key));
}

/** Clear the whole watch history («Очистить» + confirmation in «Моё»). */
export function clearHistory(): void {
  if (migrationPending) {
    pendingMigrationClear = true;
    pendingMigrationRemovals.clear();
  }
  if (items.length === 0) return;
  stateVersion += 1;
  items = [];
  notifyListeners();
  enqueueMutation((activeStore) => clearLocalHistory(activeStore));
}

export function subscribeHistory(callback: () => void): () => void {
  listeners.add(callback);
  return () => {
    listeners.delete(callback);
  };
}

/** Test seam: waits for a pending legacy retry and queued SQLite writes. */
export async function flushHistory(): Promise<void> {
  const pendingRetry = retryTask;
  if (pendingRetry !== undefined) {
    await pendingRetry.catch(() => undefined);
  }
  await opQueue.catch(() => undefined);
}
