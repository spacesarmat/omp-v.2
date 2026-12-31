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

import type { HistoryEvent, UserDataStore } from '@omp/userdata';
import {
  clearLocalHistory,
  listLocalHistory,
  putLocalMediaMeta,
  recordLocalHistory,
  removeLocalHistory,
} from '@omp/userdata';
import type { AppStorage } from '../data/app-storage';
import type { StorageLike } from './backendAuth';
import { errorTag } from './errorTag';
import {
  LEGACY_HISTORY_KEY,
  LEGACY_HISTORY_LIMIT,
  importLegacyHistoryForAccount,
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
let initialized = false;
let accountProfileId: string | undefined;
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
type QueuedMutation = (
  | { kind: 'record'; record: HistoryRecord; reload: false }
  | { kind: 'remove'; key: string; reload: true }
  | { kind: 'clear'; reload: false }
) & { scope?: string };
let queue: QueuedMutation[] = [];
let queuePaused = false;
let queueBlocked = false;
let mutationRetryTimer: ReturnType<typeof setTimeout> | undefined;
let draining: Promise<void> | undefined;
let needsReload = false;
const transferPauseTokens = new Set<HistoryPauseToken>();

function currentScope(): string {
  return accountProfileId !== undefined
    ? `account:${accountProfileId}`
    : 'local';
}

function isPermanentMutationError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'INVALID_INPUT'
  );
}

function clearMutationRetry(): void {
  if (mutationRetryTimer === undefined) return;
  clearTimeout(mutationRetryTimer);
  mutationRetryTimer = undefined;
}

function scheduleMutationRetry(): void {
  if (mutationRetryTimer !== undefined) return;
  mutationRetryTimer = setTimeout(() => {
    mutationRetryTimer = undefined;
    if (!queueBlocked || queuePaused) return;
    queueBlocked = false;
    // A retried record/clear has reload=false; reload the visible list once the
    // retried head and the actions behind it have committed.
    needsReload = true;
    scheduleDrain();
  }, 1000);
  const timer = mutationRetryTimer as { unref?: () => void };
  if (typeof timer.unref === 'function') timer.unref();
}
const listeners = new Set<() => void>();

export type HistoryPauseToken = symbol;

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
    const records = await listLocalHistory(activeStore, HISTORY_LIMIT, {
      profileId: accountProfileId,
    });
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
    if (queue.length > 0 && !queuePaused && !queueBlocked) scheduleDrain();
  });
}

function parseHistoryKey(key: string): { mediaType: 'movie' | 'tv'; tmdbId: number } | undefined {
  const separator = key.indexOf(':');
  if (separator <= 0) return undefined;
  const mediaType = key.slice(0, separator);
  const idText = key.slice(separator + 1);
  if (mediaType !== 'movie' && mediaType !== 'tv') return undefined;
  if (!/^-?\d+$/.test(idText)) return undefined;
  const tmdbId = Number(idText);
  if (!Number.isSafeInteger(tmdbId)) return undefined;
  return { mediaType, tmdbId };
}

async function applyAccountMutation(
  activeStore: UserDataStore,
  profileId: string,
  action: QueuedMutation,
): Promise<void> {
  if (action.kind === 'record') {
    const record = action.record;
    const deviceId = await activeStore.ensureDeviceId();
    const event: HistoryEvent = {
      eventId: activeStore.nextEntityId(),
      profileId,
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
      ...(deviceName !== undefined ? { deviceName } : {}),
      deleted: false,
    };
    // Display data first: if this write fails, no history event was committed
    // and the retried action creates the event only once.
    await putLocalMediaMeta(activeStore, toLocalHistoryInput(record));
    await activeStore.addHistory(event);
    return;
  }
  if (action.kind === 'remove') {
    const parsed = parseHistoryKey(action.key);
    if (parsed === undefined) return;
    // Read the whole profile view once: the timestamp-only page cursor can
    // skip events that share a boundary timestamp across pages.
    const result = await activeStore.listHistory(
      0,
      Number.MAX_SAFE_INTEGER,
      { profileId },
    );
    for (const event of result.events) {
      if (
        event.mediaType === parsed.mediaType &&
        event.tmdbId === parsed.tmdbId
      ) {
        await activeStore.deleteHistory(event.eventId);
      }
    }
    return;
  }
  await activeStore.clearHistory(profileId);
}

async function applyMutation(
  activeStore: UserDataStore,
  action: QueuedMutation,
): Promise<void> {
  if (accountProfileId !== undefined) {
    await applyAccountMutation(activeStore, accountProfileId, action);
    return;
  }
  if (action.kind === 'record') {
    await recordLocalHistory(activeStore, toLocalHistoryInput(action.record));
    return;
  }
  if (action.kind === 'remove') {
    await removeLocalHistory(activeStore, action.key);
    return;
  }
  await clearLocalHistory(activeStore);
}

async function drainQueue(): Promise<void> {
  for (;;) {
    while (!queuePaused && !queueBlocked && queue.length > 0) {
      const action = queue[0] as QueuedMutation;
      const activeStore = store;
      if (activeStore === null) {
        // Keep the mutation for the next bind/resume instead of dropping it.
        queueBlocked = true;
        needsReload = true;
        break;
      }
      try {
        await applyMutation(activeStore, action);
        queue.shift();
        if (action.reload) needsReload = true;
      } catch (error) {
        warnFailure('mutation failed', error);
        needsReload = true;
        if (isPermanentMutationError(error)) {
          queue.shift();
          continue;
        }
        // Preserve queue order: newer actions must not commit before this one.
        queueBlocked = true;
        scheduleMutationRetry();
        break;
      }
    }
    if (queuePaused) return;
    if (!needsReload) return;
    needsReload = false;
    const result = await refreshFromStore();
    if (result === 'updated') notifyListeners();
    else if (result === 'skipped') needsReload = true;
    if (queueBlocked) return;
    if (queue.length === 0 && !needsReload) return;
  }
}

async function waitForQueue(): Promise<void> {
  for (;;) {
    if (draining !== undefined) {
      await draining.catch(() => undefined);
      continue;
    }
    if (queuePaused || queueBlocked) return;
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

function enqueueMutation(action: QueuedMutation): void {
  action.scope = currentScope();
  queue.push(action);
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
  if (clear) {
    enqueueMutation({ kind: 'clear', reload: false });
  } else {
    for (const key of removals) {
      enqueueMutation({ kind: 'remove', key, reload: true });
    }
  }
  for (const replay of replays) {
    enqueueMutation({ kind: 'record', record: replay, reload: false });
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
  const retryStore = store;
  const retryProfileId = accountProfileId;
  const retryStorage = storage;
  const task = readPromise
    .then(async () => {
      if (
        store === null ||
        storage === null ||
        store !== retryStore ||
        storage !== retryStorage ||
        accountProfileId !== retryProfileId
      ) {
        return;
      }
      const activeStorage = storage;
      if (appStorage.preFailures?.(STORAGE_KEY) === true) {
        return; // read failed again: the saved list is still untouched
      }
      const result =
        retryProfileId !== undefined
          ? await importLegacyHistoryForAccount({
              store: retryStore as UserDataStore,
              profileId: retryProfileId,
              storage: activeStorage,
              ...(deviceName !== undefined ? { deviceName } : {}),
              ...(deleteLegacyKey !== undefined ? { deleteLegacyKey } : {}),
              now: clock,
            })
          : await migrateLegacyHistory(
              migrationOptions(retryStore as UserDataStore, activeStorage),
            );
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
  deviceName = options.deviceName;
  deleteLegacyKey = options.deleteLegacyKey;
  clock = options.now ?? (() => Date.now());
  retryInFlight = false;
  retryTask = undefined;
  // A completed transfer can bind the facade to the account container before
  // the App effect calls initHistory (restart after cleanup). Keep that target
  // and any writes already queued against it instead of switching back to a
  // local handle that may already be gone.
  const keepAccountBinding =
    !initialized &&
    accountProfileId !== undefined &&
    store === options.store;
  if (keepAccountBinding) {
    // Pause and wait for the in-flight drain before prepending buffered watches
    // so the active action and the mutable queue never share a shifting head.
    queuePaused = true;
    if (draining !== undefined) {
      await draining.catch(() => undefined);
    }
    const preInit = pendingBeforeInit;
    pendingBeforeInit = [];
    const scope = currentScope();
    if (preInit.length > 0) {
      const actions: QueuedMutation[] = preInit.map((record) => ({
        kind: 'record',
        record,
        reload: false,
        scope,
      }));
      queue = [...actions, ...queue];
      const preInitKeys = new Set(preInit.map((item) => item.key));
      items = [
        ...preInit,
        ...items.filter((item) => !preInitKeys.has(item.key)),
      ].slice(0, HISTORY_LIMIT);
      stateVersion += 1;
      needsReload = true;
    }
    pendingMigrationClear = false;
    pendingMigrationRemovals.clear();
    pendingMigrationWatches.clear();
    initialized = true;
    // A transfer without the legacy-cleanup callback can bind history before
    // initHistory. Still import the unread legacy key into that bound store so
    // a later cleanup cannot delete records that were never copied.
    migrationPending = true;
    queuePaused = true;
    queueBlocked = false;
    clearMutationRetry();
    try {
      const result = await importLegacyHistoryForAccount({
        store: store as UserDataStore,
        profileId: accountProfileId as string,
        storage,
        ...(deviceName !== undefined ? { deviceName } : {}),
        ...(deleteLegacyKey !== undefined ? { deleteLegacyKey } : {}),
        now: clock,
      });
      migrationPending = result.status === 'pending';
    } catch (error) {
      warnFailure('init failed', error);
      migrationPending = true;
    }
    queuePaused = transferPauseTokens.size > 0;
    if (queue.length > 0) scheduleDrain();
    if (migrationPending) {
      await reconcile();
    } else {
      await completeMigration();
    }
    return;
  }
  const preInit = pendingBeforeInit;
  pendingBeforeInit = [];
  migrationPending = false;
  pendingMigrationClear = false;
  pendingMigrationRemovals.clear();
  pendingMigrationWatches.clear();
  queue = [];
  queuePaused = true;
  queueBlocked = false;
  clearMutationRetry();
  needsReload = false;
  stateVersion = 0;
  items = preInit.map((record) => ({ ...record }));
  // Buffered watches go first so removals/clears made during init stay later
  // in the queue. The queue is paused until the migration transaction ends.
  for (const record of preInit) {
    queue.push({ kind: 'record', record, reload: false, scope: 'local' });
  }
  store = options.store;
  accountProfileId = undefined;
  initialized = true;
  migrationPending = true;
  try {
    const result = await migrateLegacyHistory(
      migrationOptions(options.store, storage),
    );
    migrationPending = result.status === 'pending';
  } catch (error) {
    warnFailure('init failed', error);
    migrationPending = true;
  }
  queuePaused = transferPauseTokens.size > 0;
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
  enqueueMutation({ kind: 'record', record: nextRecord, reload: false });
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
  enqueueMutation({ kind: 'remove', key, reload: true });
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
  enqueueMutation({ kind: 'clear', reload: false });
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

/** True once initHistory confirmed the target store and started migration. */
export function isHistoryInitialized(): boolean {
  return initialized;
}

/** True while a local clear/remove is still waiting to commit before transfer. */
export function hasPendingLocalDestructiveHistory(): boolean {
  const scope = currentScope();
  return queue.some(
    (action) =>
      (action.scope ?? scope) === 'local' &&
      (action.kind === 'clear' || action.kind === 'remove'),
  );
}


/**
 * Stops the write drain before the local container is retired so accepted
 * watches queue up instead of hitting a closed store. Waits for the action
 * already in flight (if any) to finish on the still-open old store. Each
 * caller owns its token, so an overlapping inspection can never resume a
 * transfer's pause (or the other way around).
 */
export async function pauseHistoryForTransfer(): Promise<HistoryPauseToken> {
  const token: HistoryPauseToken = Symbol('history-pause');
  transferPauseTokens.add(token);
  queuePaused = true;
  for (;;) {
    const active = draining;
    if (active === undefined) return token;
    await active.catch(() => undefined);
  }
}

function setHistoryBinding(
  nextStore: UserDataStore,
  profileId?: string,
  moveLocalFailures = false,
): void {
  const previousScope = currentScope();
  store = nextStore;
  accountProfileId = profileId;
  const targetScope = currentScope();
  stateVersion += 1;
  migrationPending = false;
  pendingMigrationClear = false;
  pendingMigrationRemovals.clear();
  pendingMigrationWatches.clear();
  const wasBlocked = queueBlocked;
  const nextQueue: QueuedMutation[] = [];
  for (const action of queue) {
    const scope = action.scope ?? previousScope;
    const keep =
      scope === targetScope ||
      (moveLocalFailures &&
        scope === 'local' &&
        action.kind === 'record' &&
        targetScope.startsWith('account:'));
    if (keep) nextQueue.push({ ...action, scope: targetScope });
  }
  const dropped = nextQueue.length !== queue.length;
  queue = nextQueue;
  queueBlocked = false;
  clearMutationRetry();
  if (wasBlocked || dropped || previousScope !== targetScope) {
    needsReload = true;
  }
  if (!queuePaused && (queue.length > 0 || needsReload)) scheduleDrain();
}

/** Swaps the persistence target while the queue is paused; items stay shown. */
export function bindHistoryToLocal(nextStore: UserDataStore): void {
  setHistoryBinding(nextStore);
}

/** Binds the facade to one account profile while the queue is paused. */
export function bindHistoryToAccount(
  nextStore: UserDataStore,
  profileId: string,
  options: { moveLocalFailures?: boolean } = {},
): void {
  setHistoryBinding(nextStore, profileId, options.moveLocalFailures === true);
}

export type HistoryMode = 'none' | 'local' | 'account';

/** Where the facade persists right now. */
export function getHistoryMode(): HistoryMode {
  if (store === null) return 'none';
  return accountProfileId === undefined ? 'local' : 'account';
}

/** Current store and account profile, or null before the first bind/init. */
export function getHistoryBinding(): {
  store: UserDataStore;
  profileId?: string;
} | null {
  if (store === null) return null;
  return {
    store,
    ...(accountProfileId !== undefined ? { profileId: accountProfileId } : {}),
  };
}

/** Re-reads the visible history from the current store and notifies the UI. */
export async function refreshHistory(): Promise<void> {
  if (queuePaused) return;
  if (queueBlocked) {
    clearMutationRetry();
    queueBlocked = false;
  }
  if (queue.length > 0) scheduleDrain();
  await waitForQueue();
  if (queuePaused) return;
  const result = await refreshFromStore();
  if (result === 'updated') notifyListeners();
}

/** Resumes the caller's pause; the queue drains only after the last release. */
export function resumeHistoryAfterTransfer(token: HistoryPauseToken): void {
  if (!transferPauseTokens.delete(token)) return;
  if (transferPauseTokens.size > 0) return;
  if (queueBlocked) needsReload = true;
  queueBlocked = false;
  clearMutationRetry();
  queuePaused = false;
  if (queue.length > 0 || needsReload) scheduleDrain();
}
