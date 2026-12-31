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
const pendingMigrationWatches = new Map<string, HistoryRecord>();
let pendingBeforeInit: HistoryRecord[] = [];
let stateVersion = 0;
interface QueuedMutation {
  task: (activeStore: UserDataStore) => Promise<void>;
  reload: boolean;
}
let queue: QueuedMutation[] = [];
let queuePaused = false;
let draining: Promise<void> | undefined;
let needsReload = false;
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

async function refreshFromStore(): Promise<'updated' | 'skipped' | 'failed'> {
  const activeStore = store;
  if (activeStore === null) return 'failed';
  const version = stateVersion;
  try {
    const records = await listLocalHistory(activeStore, HISTORY_LIMIT);
    if (stateVersion !== version || store !== activeStore) return 'skipped';
    items = records.map((record) => ({ ...record }));
    return 'updated';
  } catch (error) {
    warnFailure('load failed', error);
    return 'failed';
  }
}

function scheduleDrain(): void {
  if (queuePaused || draining !== undefined) return;
  draining = drainQueue().finally(() => {
    draining = undefined;
    if (queue.length > 0) scheduleDrain();
  });
}

async function drainQueue(): Promise<void> {
  for (;;) {
    while (!queuePaused && queue.length > 0) {
      const action = queue.shift() as QueuedMutation;
      const activeStore = store;
      if (activeStore === null) {
        needsReload = true;
        continue;
      }
      try {
        await action.task(activeStore);
        if (action.reload) needsReload = true;
      } catch (error) {
        warnFailure('mutation failed', error);
        needsReload = true;
      }
    }
    if (queuePaused) return;
    if (!needsReload) return;
    needsReload = false;
    const result = await refreshFromStore();
    if (result === 'updated') notifyListeners();
    else if (result === 'skipped') needsReload = true;
    if (queue.length === 0 && !needsReload) return;
  }
}

async function waitForQueue(): Promise<void> {
  for (;;) {
    if (draining !== undefined) {
      await draining.catch(() => undefined);
      continue;
    }
    if (queuePaused) return;
    if (queue.length > 0) {
      scheduleDrain();
      continue;
    }
    return;
  }
}

async function reconcile(): Promise<void> {
  for (;;) {
    await waitForQueue();
    const result = await refreshFromStore();
    if (result === 'updated') {
      notifyListeners();
      return;
    }
    if (result === 'failed') return;
  }
}

function toLocalHistoryInput(record: HistoryRecord) {
  return {
    mediaType: record.kind,
    tmdbId: record.id,
    title: record.title,
    poster: record.poster,
    year: record.year,
    rating: record.rating,
    watchedAt: record.watchedAt,
  };
}

function enqueueMutation(
  task: (activeStore: UserDataStore) => Promise<void>,
  reload = false,
): void {
  queue.push({ task, reload });
  scheduleDrain();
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
  const clear = pendingMigrationClear;
  const removals = [...pendingMigrationRemovals];
  const replays = [...pendingMigrationWatches.values()];
  pendingMigrationClear = false;
  pendingMigrationRemovals.clear();
  pendingMigrationWatches.clear();
  if (clear || removals.length > 0 || replays.length > 0) {
    enqueueMutation(async (activeStore) => {
      if (clear) {
        await clearLocalHistory(activeStore);
      } else {
        for (const key of removals) {
          await removeLocalHistory(activeStore, key);
        }
      }
      for (const replay of replays) {
        await recordLocalHistory(activeStore, toLocalHistoryInput(replay));
      }
    });
  }
  await reconcile();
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
  const preInit = pendingBeforeInit;
  pendingBeforeInit = [];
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
  pendingMigrationWatches.clear();
  queue = [];
  queuePaused = true;
  needsReload = false;
  stateVersion = 0;
  items = preInit.map((record) => ({ ...record }));
  // Buffered watches go first so removals/clears made during init stay later
  // in the queue. The queue is paused until the migration transaction ends.
  for (const record of preInit) {
    queue.push({
      task: (activeStore) =>
        recordLocalHistory(activeStore, toLocalHistoryInput(record)),
      reload: false,
    });
  }
  migrationPending = true;
  try {
    const result = await migrateLegacyHistory(migrationOptions(store, storage));
    migrationPending = result.status === 'pending';
  } catch (error) {
    warnFailure('init failed', error);
    migrationPending = true;
  }
  queuePaused = false;
  if (queue.length > 0) scheduleDrain();
  if (migrationPending) {
    await reconcile();
  } else {
    await completeMigration();
  }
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
  if (migrationPending) {
    if (pendingMigrationClear || pendingMigrationRemovals.has(record.key)) {
      pendingMigrationWatches.set(record.key, nextRecord);
    }
  }
  if (store === null) {
    pendingBeforeInit = items.slice();
    notifyListeners();
    return;
  }
  notifyListeners();
  enqueueMutation((activeStore) =>
    recordLocalHistory(activeStore, toLocalHistoryInput(nextRecord)),
  );
}

/** Remove one card («×» on «Продолжить»). Unknown keys are a no-op. */
export function removeHistory(key: string): void {
  if (migrationPending) {
    pendingMigrationRemovals.add(key);
    pendingMigrationWatches.delete(key);
  }
  const exists = items.some((item) => item.key === key);
  if (!exists) return;
  stateVersion += 1;
  items = items.filter((item) => item.key !== key);
  if (store === null) {
    pendingBeforeInit = items.slice();
    notifyListeners();
    return;
  }
  notifyListeners();
  enqueueMutation((activeStore) => removeLocalHistory(activeStore, key), true);
}

/** Clear the whole watch history («Очистить» + confirmation in «Моё»). */
export function clearHistory(): void {
  if (migrationPending) {
    pendingMigrationClear = true;
    pendingMigrationRemovals.clear();
    pendingMigrationWatches.clear();
  }
  if (items.length === 0) return;
  stateVersion += 1;
  items = [];
  if (store === null) {
    pendingBeforeInit = [];
    notifyListeners();
    return;
  }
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
  await waitForQueue();
}

/** True while the legacy history preload is unresolved and import is pending. */
export function isHistoryMigrationPending(): boolean {
  return migrationPending;
}

/** True when the facade has an initialized store that later writes use. */
export function hasHistoryStore(): boolean {
  return store !== null;
}

/**
 * Stops the write drain before the local container is retired so accepted
 * watches queue up instead of hitting a closed store. Waits for the action
 * already in flight (if any) to finish on the still-open old store.
 */
export async function pauseHistoryForTransfer(): Promise<void> {
  queuePaused = true;
  for (;;) {
    const active = draining;
    if (active === undefined) return;
    await active.catch(() => undefined);
  }
}

/** Swaps the persistence target while the queue is paused; items stay shown. */
export function replaceHistoryStore(nextStore: UserDataStore): void {
  store = nextStore;
  stateVersion += 1;
  migrationPending = false;
  pendingMigrationClear = false;
  pendingMigrationRemovals.clear();
  pendingMigrationWatches.clear();
  pendingBeforeInit = [];
  needsReload = false;
}

/** Resumes the paused queue against the replacement store. */
export function resumeHistoryAfterTransfer(): void {
  if (!queuePaused) return;
  queuePaused = false;
  if (queue.length > 0) scheduleDrain();
}
