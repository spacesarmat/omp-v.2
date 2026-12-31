// Mobile userdata composition root (WP4 slice 2).
//
// Chooses the SQLite container from the current auth session:
// - no account: `omp-userdata-local` (account id 'local'), no network, no
//   SyncEngine, no outbox sending;
// - account: `omp-userdata-<accountId>`, device registration gate first, then
//   UserDataStore + SyncEngine over the @omp/userdata-transport client.
//
// Lifecycle: start(reason) is coalesced and generation-guarded: a logout or
// account switch supersedes an in-flight start at its next checkpoint, so a
// stale chain never publishes a store or pairs an engine with the wrong
// account. handleLogout drains the account engine, makes one best-effort push,
// deletes only the account database when the outbox is empty, and never
// touches `omp-userdata-local`. All failures are recorded in getSyncError()
// (tag-only logs) and never throw into the UI.

import type { SecretStore } from '@omp/torrserver';
import {
  DeviceRegistrationError,
  SqliteStorageBackend,
  SyncEngine,
  createUuid4,
  createUuid7,
  ensureFirstProfile,
  resolveReconciliation,
  type DeviceApi,
  type ReconciliationDecision,
  type ReconciliationResult,
  type SqliteDriver,
  type SyncApi,
  type SyncTriggerReason,
  type UuidRandomSource,
  UserDataStore,
} from '@omp/userdata';
import {
  flushHistory,
  hasHistoryStore,
  isHistoryMigrationPending,
  pauseHistoryForTransfer,
  replaceHistoryStore,
  resumeHistoryAfterTransfer,
} from '../history';
import { errorTag } from '../errorTag';
import {
  executeLocalTransfer,
  inspectLocalTransfer,
  type ExecuteLocalTransferResult,
  type LocalTransferPrompt,
} from '../localTransfer';
import type { BackendAuth } from '../backendAuth';
import { createDeviceIdStore, type DeviceIdStore } from './deviceId';
import type { SessionBinding } from './sessionTransport';

export const LOCAL_ACCOUNT_ID = 'local';

export type LogoutOutcome =
  | { state: 'cleared' }
  | { state: 'unpushed'; count?: number };

export interface SyncResultLike {
  ok: boolean;
  error: string | null;
  /** Pull outcome of the round; present on a real SyncEngine result. */
  pull?: { cursor: number } | null;
}

/** Structural view of UserDataStore the service drives. */
export interface StoreSeam {
  init(accountId: string): Promise<void>;
  close(): void;
  countOutbox(): Promise<number>;
  releaseDeviceHolds(): Promise<number>;
  ensureDeviceId(): Promise<string>;
}

/** Structural view of SyncEngine the service drives. */
export interface EngineSeam {
  start(): void;
  stop(): void;
  syncOnce(reason?: SyncTriggerReason): Promise<SyncResultLike>;
  awaitIdle(): Promise<void>;
}

/** Transport seam: sync + device registration (UserDataTransport subset). */
export type TransportSeam = SyncApi & DeviceApi;

export interface EngineOptsSeam {
  deviceId: string;
  clientVersion?: string;
  backoffMs?: number;
  intervalMs?: number;
  onResult?: (result: SyncResultLike) => void;
}

export interface MobileUserDataSeams {
  openStore(accountId: string): Promise<StoreSeam>;
  createEngine(
    store: StoreSeam,
    api: TransportSeam,
    opts: EngineOptsSeam,
  ): EngineSeam;
  deleteDatabase(accountId: string): Promise<void>;
}

export interface MobileUserDataServices {
  start(reason: SyncTriggerReason): void;
  /** Opens the local container without restoring credentials (after logout). */
  startLocal(reason: SyncTriggerReason): void;
  /**
   * WP5: returns the device-local container store used by the SQLite history
   * facade. Reuses the active local store when local mode is open; in account
   * mode opens `omp-userdata-local` once without touching the account sync.
   */
  getLocalHistoryStore(): Promise<UserDataStore>;
  /**
   * WP6: current local-to-account transfer prompt (null when nothing waits,
   * the account is not synced yet, or the user declined this session).
   */
  getLocalTransferPrompt(): LocalTransferPrompt | null;
  /** Subscribes to transfer prompt changes (login/logout/ready/cleanup). */
  onLocalTransferPromptChange(
    listener: (prompt: LocalTransferPrompt | null) => void,
  ): () => void;
  /** Defers the transfer until the next sign-in; local data stays intact. */
  declineLocalTransfer(): void;
  /**
   * Runs the transfer after explicit user confirmation and a successful
   * bootstrap/pull. Returns deferred when the account is not ready.
   */
  resolveLocalTransfer(
    targetProfileId: string,
    options?: { deleteLegacyHistory?: () => Promise<void> },
  ): Promise<
    | ExecuteLocalTransferResult
    | { status: 'deferred'; reason: 'not-ready' }
  >;
  /** Creates the default personal profile in the account container. */
  createTransferProfile(): Promise<void>;
  /** Resolves a pending profile reconciliation (map/rename) before transfer. */
  resolveTransferReconciliation(
    decision: ReconciliationDecision,
  ): Promise<ReconciliationResult>;
  handleLogout(): Promise<LogoutOutcome>;
  getSyncError(): Error | null;
  /**
   * CodeRabbit PR #106: true when the last start failed permanently because
   * this device ID already belongs to another account
   * (device_account_conflict). The UI shows this instead of a silent pause.
   */
  hasDeviceAccountConflict(): boolean;
  /**
   * Greptile PR #106: subscribes to device-account conflict state changes so
   * the UI notices a conflict that arrives from an automatic retry. Returns
   * the unsubscribe function.
   */
  onDeviceAccountConflictChange(
    listener: (conflict: boolean) => void,
  ): () => void;
  dispose(): Promise<void>;
  /** Test/introspection seam: reason the last start could not complete. */
  flush(): Promise<void>;
}

export interface CreateMobileUserDataOptions {
  auth: BackendAuth;
  transport: TransportSeam;
  /**
   * Builds the transport used by one account engine, bound to the session
   * and backend URL at engine creation (CodeRabbit PR #106). An old engine's
   * in-flight round then fails NO_TOKEN instead of sending old outbox data
   * with a newer session token to a newer backend. Defaults to `transport`.
   */
  createTransport?: (binding: SessionBinding) => TransportSeam;
  driver: SqliteDriver;
  secrets: SecretStore;
  randomSource: UuidRandomSource & { close?: () => void };
  /** Platform identifier for device registration ('android' | 'ios'). */
  platform: string;
  /** Display name from OS/settings; empty/absent falls back to 'OMP <platform>'. */
  deviceName?: string;
  /** Bare semver for X-Client-Version; undefined = legacy (header omitted). */
  clientVersion?: string;
  /** Test seam for the persisted device id (defaults to SecretStore-backed). */
  deviceIdStore?: DeviceIdStore;
  /** Base delay for retrying a failed startup; default 5000 ms. */
  startRetryBaseMs?: number;
  /** Maximum delay for retrying a failed startup; default 60000 ms. */
  startRetryMaxMs?: number;
  seams?: MobileUserDataSeams;
}

export const DEFAULT_START_RETRY_BASE_MS = 5_000;
export const DEFAULT_START_RETRY_MAX_MS = 60_000;

interface PendingStart {
  reason: SyncTriggerReason;
  localOnly: boolean;
}

type ActiveContainer =
  | { kind: 'local'; accountId: typeof LOCAL_ACCOUNT_ID }
  | { kind: 'account'; accountId: string };

function toError(error: unknown, fallback: string): Error {
  return error instanceof Error ? error : new Error(fallback);
}

/** True for the permanent device_account_conflict registration rejection. */
export function isDeviceAccountConflict(error: unknown): boolean {
  return (
    error instanceof DeviceRegistrationError &&
    error.code === 'device_account_conflict'
  );
}

function defaultSeams(
  driver: SqliteDriver,
  backend: SqliteStorageBackend,
  uuid4: () => string,
  uuid7: () => string,
): MobileUserDataSeams {
  return {
    async openStore(accountId: string): Promise<UserDataStore> {
      const store = new UserDataStore({
        storageBackend: backend,
        randomId: uuid4,
        uuidProvider: uuid7,
      });
      try {
        await store.init(accountId);
      } catch (error) {
        store.close();
        throw error;
      }
      return store;
    },
    createEngine(
      store: StoreSeam,
      api: TransportSeam,
      engineOpts: EngineOptsSeam,
    ): SyncEngine {
      return new SyncEngine(
        store as unknown as UserDataStore,
        api,
        engineOpts,
      );
    },
    deleteDatabase(accountId: string): Promise<void> {
      return backend.deleteDatabase(accountId);
    },
  };
}

export function createMobileUserData(
  options: CreateMobileUserDataOptions,
): MobileUserDataServices {
  const { auth, transport, driver, secrets, randomSource } = options;
  const uuid7 = createUuid7({ randomSource });
  const uuid4 = createUuid4({ randomSource });
  const backend = new SqliteStorageBackend({ driver });
  const seams =
    options.seams ?? defaultSeams(driver, backend, uuid4, uuid7);
  const deviceIdStore =
    options.deviceIdStore ?? createDeviceIdStore({ secrets, randomSource });
  const platform = options.platform;
  const displayName =
    options.deviceName !== undefined && options.deviceName.trim() !== ''
      ? options.deviceName.trim()
      : undefined;
  const registrationName = displayName ?? `OMP ${platform}`;

  const retryBaseMs =
    options.startRetryBaseMs ?? DEFAULT_START_RETRY_BASE_MS;
  const retryMaxMs = options.startRetryMaxMs ?? DEFAULT_START_RETRY_MAX_MS;

  let storeRef: StoreSeam | undefined;
  let localStoreRef: StoreSeam | undefined;
  let localStorePromise: Promise<StoreSeam> | undefined;
  let localDeviceEnsured = false;
  let localCleanupDone = false;
  let historyRebindPending = false;
  let engineRef: EngineSeam | undefined;
  let engineBinding: SessionBinding | undefined;
  let activeContainer: ActiveContainer | undefined;
  let startPromise: Promise<void> | undefined;
  let pendingStart: PendingStart | undefined;
  let startGeneration = 0;
  let syncError: Error | null = null;
  let disposed = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryDelayMs = retryBaseMs;
  const conflictListeners = new Set<(conflict: boolean) => void>();
  let conflictState = false;
  let accountSyncReady = false;
  let transferInFlight:
    | Promise<
        | ExecuteLocalTransferResult
        | { status: 'deferred'; reason: 'not-ready' }
      >
    | undefined;
  let transferPrompt: LocalTransferPrompt | null = null;
  let transferEvaluation = 0;
  let declinedAccountId: string | undefined;
  const transferListeners = new Set<
    (prompt: LocalTransferPrompt | null) => void
  >();

  function setSyncError(next: Error | null): void {
    syncError = next;
    const conflict = isDeviceAccountConflict(next);
    if (conflict === conflictState) return;
    conflictState = conflict;
    for (const listener of conflictListeners) {
      try {
        listener(conflict);
      } catch {
        // listener errors must not break the service
      }
    }
  }

  function setTransferPrompt(next: LocalTransferPrompt | null): void {
    if (transferPrompt === next) return;
    transferPrompt = next;
    for (const listener of transferListeners) {
      try {
        listener(next);
      } catch {
        // listener errors must not break the service
      }
    }
  }

  function clearRetry(): void {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  }

  function resetRetry(): void {
    clearRetry();
    retryDelayMs = retryBaseMs;
  }

  function scheduleRetry(localOnly: boolean): void {
    if (disposed || retryTimer !== undefined) return;
    const delay = retryDelayMs;
    retryDelayMs = Math.min(delay * 2, retryMaxMs);
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (disposed) return;
      if (localOnly) {
        // CodeRabbit PR #106: a local-only retry must not call auth.init() and
        // restore a retained credential after logout.
        pendingStart = { reason: 'retry', localOnly: true };
        ensureStartChain();
      } else {
        start('retry');
      }
    }, delay);
  }

  function stopRuntime(): void {
    if (engineRef !== undefined) {
      try {
        engineRef.stop();
      } catch {
        // best-effort stop
      }
      engineRef = undefined;
    }
    engineBinding = undefined;
    if (storeRef !== undefined) {
      const active = storeRef;
      storeRef = undefined;
      // The local store stays open: the history facade may hold it and it is
      // reused when the service returns to local mode. dispose() closes it.
      if (active !== localStoreRef) {
        try {
          active.close();
        } catch {
          // best-effort close
        }
      }
    }
    activeContainer = undefined;
    accountSyncReady = false;
    transferEvaluation += 1;
    setTransferPrompt(null);
  }

  function isStale(generation: number): boolean {
    return disposed || generation !== startGeneration;
  }

  function applySyncResult(result: SyncResultLike): void {
    setSyncError(
      result.ok ? null : new Error(result.error ?? 'userData: sync failed'),
    );
    if (
      result.error === null &&
      result.pull !== undefined &&
      result.pull !== null
    ) {
      accountSyncReady = true;
      void refreshTransferPrompt();
    }
  }

  function trackSync(
    engine: EngineSeam,
    reason: SyncTriggerReason,
  ): Promise<SyncResultLike> {
    return engine.syncOnce(reason).then(
      (result) => {
        // CodeRabbit PR #106: a round from a replaced engine must not
        // overwrite the current engine's sync status.
        if (engineRef === engine) applySyncResult(result);
        return result;
      },
      (error: unknown) => {
        const tracked = toError(error, 'userData: sync failed');
        if (engineRef === engine) setSyncError(tracked);
        return { ok: false, error: tracked.message };
      },
    );
  }

  async function acquireLocalStore(): Promise<StoreSeam> {
    // An explicit local-store request (history facade or local mode) cancels
    // the skip that prevents refreshTransferPrompt from recreating a deleted
    // local container on every sync round.
    localCleanupDone = false;
    if (localStoreRef !== undefined) return localStoreRef;
    if (disposed) throw new Error('userData: disposed');
    if (localStorePromise !== undefined) return localStorePromise;
    const promise = (async () => {
      const store = await seams.openStore(LOCAL_ACCOUNT_ID);
      if (disposed) {
        store.close();
        throw new Error('userData: disposed');
      }
      if (localStoreRef === undefined) {
        localStoreRef = store;
        return store;
      }
      store.close();
      return localStoreRef;
    })().finally(() => {
      if (localStorePromise === promise) localStorePromise = undefined;
    });
    localStorePromise = promise;
    return promise;
  }

  async function rebindFreshLocalStore(): Promise<void> {
    const fresh = await seams.openStore(LOCAL_ACCOUNT_ID);
    if (disposed) {
      fresh.close();
      return;
    }
    localStoreRef = fresh;
    localStorePromise = undefined;
    localDeviceEnsured = false;
    historyRebindPending = false;
    replaceHistoryStore(fresh as unknown as UserDataStore);
  }

  async function recoverHistoryRebind(): Promise<boolean> {
    if (!historyRebindPending) return true;
    try {
      await rebindFreshLocalStore();
      resumeHistoryAfterTransfer();
      try {
        await flushHistory();
      } catch {
        // queued writes stay in the facade and drain on the next attempt
      }
      return true;
    } catch (error) {
      console.warn('[omp] local history rebound failed:', errorTag(error));
      return false;
    }
  }

  async function cleanupLocalContainer(): Promise<boolean> {
    const local = localStoreRef;
    const historyActive = hasHistoryStore();
    if (historyActive) {
      try {
        await pauseHistoryForTransfer();
      } catch {
        // best-effort pause; cleanup must still run
      }
    }
    localStoreRef = undefined;
    localStorePromise = undefined;
    localDeviceEnsured = false;
    if (local !== undefined) {
      try {
        local.close();
      } catch {
        // best-effort close before delete
      }
    }
    let deleted = false;
    try {
      await seams.deleteDatabase(LOCAL_ACCOUNT_ID);
      localCleanupDone = true;
      deleted = true;
    } catch (error) {
      localCleanupDone = false;
      setSyncError(toError(error, 'userData: local database delete failed'));
    }
    if (historyActive) {
      try {
        await rebindFreshLocalStore();
        resumeHistoryAfterTransfer();
      } catch (error) {
        historyRebindPending = true;
        console.warn('[omp] local history rebound failed:', errorTag(error));
      }
    }
    return deleted;
  }

  function readyAccountStore():
    | { accountId: string; accountStore: StoreSeam }
    | undefined {
    const container = activeContainer;
    const accountStore = storeRef;
    if (
      disposed ||
      container?.kind !== 'account' ||
      accountStore === undefined ||
      !accountSyncReady
    ) {
      return undefined;
    }
    return { accountId: container.accountId, accountStore };
  }

  async function runManualSync(
    engine: EngineSeam | undefined,
    rounds: number,
  ): Promise<void> {
    if (engine === undefined || engineRef !== engine) return;
    for (let i = 0; i < rounds; i += 1) {
      if (engineRef !== engine) return;
      await trackSync(engine, 'manual');
    }
  }

  async function refreshTransferPrompt(): Promise<void> {
    const evaluation = ++transferEvaluation;
    const generation = startGeneration;
    const ready = readyAccountStore();
    if (ready === undefined) {
      setTransferPrompt(null);
      return;
    }
    const { accountId, accountStore } = ready;
    if (declinedAccountId === accountId) {
      setTransferPrompt(null);
      return;
    }
    if (isHistoryMigrationPending()) {
      setTransferPrompt(null);
      return;
    }
    if (
      localCleanupDone &&
      localStoreRef === undefined &&
      localStorePromise === undefined &&
      !historyRebindPending
    ) {
      setTransferPrompt(null);
      return;
    }
    if (!(await recoverHistoryRebind())) {
      setTransferPrompt(null);
      return;
    }
    const historyActive = hasHistoryStore();
    if (historyActive) {
      // Pause before inspection so a write accepted after the snapshot can
      // never be deleted by cleanup; it stays queued for the fresh container.
      try {
        await pauseHistoryForTransfer();
      } catch {
        // best-effort pause
      }
    }
    try {
      const localStore = await acquireLocalStore();
      if (
        disposed ||
        evaluation !== transferEvaluation ||
        startGeneration !== generation ||
        activeContainer?.kind !== 'account' ||
        activeContainer.accountId !== accountId ||
        storeRef !== accountStore ||
        !accountSyncReady
      ) {
        return;
      }
      const state = await inspectLocalTransfer({
        localStore: localStore as unknown as UserDataStore,
        accountStore: accountStore as unknown as UserDataStore,
        accountId,
      });
      if (evaluation !== transferEvaluation) return;
      if (state.kind === 'already') {
        await cleanupLocalContainer();
        setTransferPrompt(null);
        return;
      }
      if (state.kind === 'prompt' && declinedAccountId !== accountId) {
        setTransferPrompt(state.prompt);
      } else {
        setTransferPrompt(null);
      }
    } catch (error) {
      if (evaluation === transferEvaluation) {
        console.warn('[omp] local transfer check failed:', errorTag(error));
      }
    } finally {
      if (historyActive && !historyRebindPending) {
        resumeHistoryAfterTransfer();
      }
    }
  }

  async function openLocal(generation: number): Promise<void> {
    if (
      activeContainer?.kind === 'local' &&
      activeContainer.accountId === LOCAL_ACCOUNT_ID &&
      storeRef !== undefined
    ) {
      return; // already in local mode
    }
    stopRuntime();
    if (isStale(generation)) return;
    setSyncError(null);
    const store = await acquireLocalStore();
    if (isStale(generation)) return;
    if (!localDeviceEnsured) {
      localDeviceEnsured = true;
      // Device-local device id in the local container meta (used by the
      // history import in WP5); fail-safe: the local container stays usable.
      try {
        await store.ensureDeviceId();
      } catch (error) {
        if (!isStale(generation)) {
          setSyncError(toError(error, 'userData: local device id failed'));
        }
      }
    }
    if (isStale(generation)) return;
    storeRef = store;
    activeContainer = { kind: 'local', accountId: LOCAL_ACCOUNT_ID };
  }

  async function openAccount(
    accountId: string,
    reason: SyncTriggerReason,
    generation: number,
    binding: SessionBinding,
  ): Promise<void> {
    const sessionMatches = (): boolean => {
      const live = auth.getSession();
      return (
        live !== null &&
        live.token === binding.token &&
        live.accountId === accountId &&
        auth.getBaseUrl() === binding.baseUrl
      );
    };
    if (
      activeContainer?.kind === 'account' &&
      activeContainer.accountId === accountId &&
      storeRef !== undefined &&
      engineRef !== undefined &&
      engineBinding !== undefined &&
      engineBinding.token === binding.token &&
      engineBinding.baseUrl === binding.baseUrl
    ) {
      void trackSync(engineRef, reason);
      return;
    }
    stopRuntime();
    if (isStale(generation)) return;
    setSyncError(null);
    const deviceId = await deviceIdStore.get();
    if (isStale(generation) || !sessionMatches()) return;
    // Registration gate (ADR-030 D5.2): no sync rounds before the device is
    // registered. A failure is recorded and retried on the next start/login.
    await transport.registerDevice({
      deviceId,
      name: registrationName,
      platform,
    });
    if (isStale(generation) || !sessionMatches()) return;
    const store = await seams.openStore(accountId);
    if (isStale(generation) || !sessionMatches()) {
      store.close();
      return;
    }
    // Release DEVICE_UNKNOWN holds before the engine starts (client parity).
    try {
      await store.releaseDeviceHolds();
    } catch (error) {
      if (!isStale(generation) && sessionMatches()) {
        setSyncError(toError(error, 'userData: device hold release failed'));
      }
    }
    if (isStale(generation) || !sessionMatches()) {
      store.close();
      return;
    }
    let createdEngine: EngineSeam | undefined;
    try {
      // CodeRabbit PR #106: bind each engine's transport to the session and
      // backend URL captured when the engine is created.
      const api =
        options.createTransport !== undefined
          ? options.createTransport(binding)
          : transport;
      createdEngine = seams.createEngine(store, api, {
        deviceId,
        ...(options.clientVersion !== undefined
          ? { clientVersion: options.clientVersion }
          : {}),
        onResult: (result) => {
          if (createdEngine !== undefined && engineRef === createdEngine) {
            applySyncResult(result);
          }
        },
      });
    } catch (error) {
      store.close();
      throw error;
    }
    const engine = createdEngine;
    storeRef = store;
    engineRef = engine;
    engineBinding = binding;
    activeContainer = { kind: 'account', accountId };
    engine.start();
    void trackSync(engine, reason);
  }

  async function startOnce(
    reason: SyncTriggerReason,
    generation: number,
  ): Promise<void> {
    try {
      try {
        await auth.init();
      } catch (error) {
        // Fail-safe: keep the current in-memory session and continue.
        if (!isStale(generation)) {
          setSyncError(toError(error, 'userData: auth init failed'));
        }
      }
      if (isStale(generation)) return;
      const session = auth.getSession();
      if (session === null) {
        await openLocal(generation);
        if (!isStale(generation)) resetRetry();
        return;
      }
      const accountId = session.accountId;
      if (typeof accountId !== 'string' || accountId === '') {
        setSyncError(new Error('userData: session has no accountId'));
        stopRuntime();
        return;
      }
      const baseUrl = auth.getBaseUrl();
      if (baseUrl === null) {
        setSyncError(new Error('userData: session has no backend base URL'));
        stopRuntime();
        return;
      }
      await openAccount(accountId, reason, generation, {
        token: session.token,
        accountId,
        baseUrl,
      });
      if (!isStale(generation)) resetRetry();
    } catch (error) {
      if (isStale(generation)) return;
      setSyncError(toError(error, 'userData: start failed'));
      stopRuntime();
      // CodeRabbit PR #106: device_account_conflict is permanent - the server
      // rejects this device for another account on every attempt. Keep the
      // error and do not schedule a registration loop.
      if (isDeviceAccountConflict(error)) {
        return;
      }
      // Offline launch / transient registration failure: retry startup with
      // backoff so sync starts when the network returns. Sync stays behind
      // successful registration because openAccount always registers first.
      scheduleRetry(false);
    }
  }

  async function startLocalOnce(generation: number): Promise<void> {
    try {
      await openLocal(generation);
      if (!isStale(generation)) resetRetry();
    } catch (error) {
      if (isStale(generation)) return;
      setSyncError(toError(error, 'userData: local start failed'));
      stopRuntime();
      // CodeRabbit PR #106: retry a failed local-only start (e.g. a transient
      // SQLite open failure) without restoring credentials. A queued account
      // start supersedes the local-only retry, otherwise the timer could
      // switch the runtime back to local mode and stop account sync.
      if (pendingStart === undefined || pendingStart.localOnly) {
        scheduleRetry(true);
      }
    }
  }

  function ensureStartChain(): void {
    if (startPromise !== undefined) return;
    const chain = (async () => {
      while (!disposed) {
        const next = pendingStart;
        if (next === undefined) break;
        pendingStart = undefined;
        const generation = startGeneration;
        if (next.localOnly) {
          await startLocalOnce(generation);
        } else {
          await startOnce(next.reason, generation);
        }
      }
    })().catch((error: unknown) => {
      setSyncError(toError(error, 'userData: start chain failed'));
    });
    startPromise = chain;
    void chain.then(
      () => {
        if (startPromise === chain) startPromise = undefined;
      },
      () => {
        if (startPromise === chain) startPromise = undefined;
      },
    );
  }

  function start(reason: SyncTriggerReason): void {
    if (disposed) return;
    // Greptile PR #106: an account start supersedes a pending local-only
    // retry. Otherwise the timer could queue localOnly after account startup
    // and switch the runtime back to the local container, stopping account
    // sync until the next account start or app restart.
    clearRetry();
    pendingStart = { reason, localOnly: false };
    ensureStartChain();
  }

  function startLocal(reason: SyncTriggerReason): void {
    if (disposed) return;
    // A logout callback must never restore a retained token via auth.init().
    startGeneration += 1;
    declinedAccountId = undefined;
    transferEvaluation += 1;
    setTransferPrompt(null);
    resetRetry();
    pendingStart = { reason, localOnly: true };
    ensureStartChain();
  }

  function clearRuntimeRefs(
    container: ActiveContainer,
    store: StoreSeam,
    engine: EngineSeam | undefined,
  ): void {
    if (storeRef === store) storeRef = undefined;
    if (engineRef === engine) engineRef = undefined;
    if (activeContainer === container) activeContainer = undefined;
  }

  async function handleLogout(): Promise<LogoutOutcome> {
    startGeneration += 1;
    pendingStart = undefined;
    declinedAccountId = undefined;
    transferEvaluation += 1;
    setTransferPrompt(null);
    resetRetry();
    const inFlight = startPromise;
    if (inFlight !== undefined) {
      try {
        await inFlight;
      } catch {
        // start chain never rejects
      }
    }
    const container = activeContainer;
    const store = storeRef;
    const engine = engineRef;
    if (container === undefined || store === undefined) {
      stopRuntime();
      return { state: 'cleared' };
    }
    if (container.kind === 'local') {
      // Local container is device-owned and must survive logout.
      return { state: 'cleared' };
    }
    try {
      if (engine !== undefined) {
        engine.stop();
        await engine.awaitIdle();
        await trackSync(engine, 'manual');
        accountSyncReady = false;
        transferEvaluation += 1;
        setTransferPrompt(null);
      }
      const count = await store.countOutbox();
      store.close();
      clearRuntimeRefs(container, store, engine);
      if (count > 0) {
        // Keep the account DB for the next sign-in to finish syncing.
        return { state: 'unpushed', count };
      }
      try {
        await seams.deleteDatabase(container.accountId);
        return { state: 'cleared' };
      } catch (error) {
        setSyncError(toError(error, 'userData: database delete failed'));
        return { state: 'unpushed' };
      }
    } catch (error) {
      setSyncError(toError(error, 'userData: logout drain failed'));
      if (engine !== undefined) {
        try {
          engine.stop();
        } catch {
          // best-effort stop
        }
      }
      try {
        store.close();
      } catch {
        // best-effort close
      }
      clearRuntimeRefs(container, store, engine);
      return { state: 'unpushed' };
    }
  }

  async function dispose(): Promise<void> {
    if (disposed) return;
    disposed = true;
    startGeneration += 1;
    pendingStart = undefined;
    resetRetry();
    const inFlight = startPromise;
    if (inFlight !== undefined) {
      try {
        await inFlight;
      } catch {
        // start chain never rejects
      }
    }
    stopRuntime();
    if (localStoreRef !== undefined) {
      const local = localStoreRef;
      localStoreRef = undefined;
      localStorePromise = undefined;
      localDeviceEnsured = false;
      try {
        local.close();
      } catch {
        // best-effort close of the local container
      }
    }
    setTransferPrompt(null);
    transferListeners.clear();
    try {
      options.randomSource.close?.();
    } catch {
      // best-effort close of the CSPRNG handle
    }
  }

  function flush(): Promise<void> {
    return startPromise ?? Promise.resolve();
  }

  async function runLocalTransfer(
    targetProfileId: string,
    options: { deleteLegacyHistory?: () => Promise<void> },
  ): Promise<
    | ExecuteLocalTransferResult
    | { status: 'deferred'; reason: 'not-ready' }
  > {
    const ready = readyAccountStore();
    if (ready === undefined) {
      return { status: 'deferred', reason: 'not-ready' };
    }
    const { accountId, accountStore } = ready;
    try {
      await flushHistory();
    } catch (error) {
      console.warn('[omp] history flush before transfer failed:', errorTag(error));
    }
    // A pending legacy preload has not been imported into SQLite yet: copying
    // now and deleting the old key would lose those older records.
    if (isHistoryMigrationPending()) {
      return { status: 'deferred', reason: 'not-ready' };
    }
    if (!(await recoverHistoryRebind())) {
      return { status: 'deferred', reason: 'not-ready' };
    }
    const historyActive = hasHistoryStore();
    if (historyActive) {
      try {
        await pauseHistoryForTransfer();
      } catch {
        // best-effort pause; transfer must still run
      }
    }
    let rebound = false;
    const reboundFresh = async (): Promise<void> => {
      await rebindFreshLocalStore();
      rebound = true;
    };
    let result: ExecuteLocalTransferResult;
    try {
      const localStore = await acquireLocalStore();
      // A logout or account switch during the awaits supersedes this transfer.
      if (readyAccountStore()?.accountStore !== accountStore) {
        return { status: 'deferred', reason: 'not-ready' };
      }
      result = await executeLocalTransfer({
        localStore: localStore as unknown as UserDataStore,
        accountStore: accountStore as unknown as UserDataStore,
        accountId,
        targetProfileId,
        deleteLocalDatabase: async () => {
          await seams.deleteDatabase(LOCAL_ACCOUNT_ID);
          if (historyActive) {
            try {
              await reboundFresh();
            } catch (error) {
              historyRebindPending = true;
              console.warn(
                '[omp] local history rebound failed:',
                errorTag(error),
              );
            }
          }
        },
        closeLocalStore: () => {
          if (localStoreRef === localStore) {
            localStoreRef = undefined;
            localStorePromise = undefined;
            localDeviceEnsured = false;
          }
          try {
            localStore.close();
          } catch {
            // best-effort close before delete
          }
        },
        ...(options.deleteLegacyHistory !== undefined
          ? { deleteLegacyHistory: options.deleteLegacyHistory }
          : {}),
      });
      if (result.status === 'transferred' && historyActive && !rebound) {
        // The local delete failed after the old store was closed: give the
        // facade a live handle to the still-existing database.
        try {
          await reboundFresh();
        } catch (error) {
          historyRebindPending = true;
          console.warn('[omp] local history rebound failed:', errorTag(error));
        }
      }
    } finally {
      if (historyActive && !historyRebindPending) {
        resumeHistoryAfterTransfer();
      }
    }
    setTransferPrompt(null);
    if (result.status === 'blocked') return result;
    if (historyActive) {
      // Persist watches accepted while the transfer was running (queued on the
      // paused facade) into the fresh local container before offering them.
      try {
        await flushHistory();
      } catch {
        // best-effort flush; the next start retries the pending write
      }
    }
    localCleanupDone = result.localDeleted;
    void refreshTransferPrompt();
    void runManualSync(engineRef, 2).catch((error) => {
      console.warn('[omp] local transfer sync failed:', errorTag(error));
    });
    return result;
  }

  function resolveLocalTransfer(
    targetProfileId: string,
    options: { deleteLegacyHistory?: () => Promise<void> } = {},
  ): Promise<
    | ExecuteLocalTransferResult
    | { status: 'deferred'; reason: 'not-ready' }
  > {
    // A second tap while a transfer is running joins the same run, so the
    // account commit and local cleanup happen only once.
    if (transferInFlight !== undefined) return transferInFlight;
    const promise = runLocalTransfer(targetProfileId, options).finally(() => {
      if (transferInFlight === promise) transferInFlight = undefined;
    });
    transferInFlight = promise;
    return promise;
  }

  async function createTransferProfile(): Promise<void> {
    const ready = readyAccountStore();
    if (ready === undefined) {
      throw new Error('userData: account is not ready');
    }
    await ensureFirstProfile(ready.accountStore as unknown as UserDataStore);
    await runManualSync(engineRef, 2);
    await refreshTransferPrompt();
  }

  async function resolveTransferReconciliation(
    decision: ReconciliationDecision,
  ): Promise<ReconciliationResult> {
    const ready = readyAccountStore();
    if (ready === undefined) {
      throw new Error('userData: account is not ready');
    }
    const result = await resolveReconciliation(
      ready.accountStore as unknown as UserDataStore,
      decision,
    );
    if (result.status === 'resolved') {
      await runManualSync(engineRef, 1);
    }
    await refreshTransferPrompt();
    return result;
  }

  return {
    start,
    startLocal,
    async getLocalHistoryStore() {
      return (await acquireLocalStore()) as unknown as UserDataStore;
    },
    getLocalTransferPrompt(): LocalTransferPrompt | null {
      return transferPrompt;
    },
    onLocalTransferPromptChange(listener) {
      transferListeners.add(listener);
      return () => {
        transferListeners.delete(listener);
      };
    },
    declineLocalTransfer() {
      const container = activeContainer;
      if (container?.kind === 'account') {
        declinedAccountId = container.accountId;
      }
      transferEvaluation += 1;
      setTransferPrompt(null);
    },
    resolveLocalTransfer,
    createTransferProfile,
    resolveTransferReconciliation,
    handleLogout,
    getSyncError(): Error | null {
      return syncError;
    },
    hasDeviceAccountConflict(): boolean {
      return conflictState;
    },
    onDeviceAccountConflictChange(listener) {
      conflictListeners.add(listener);
      return () => {
        conflictListeners.delete(listener);
      };
    },
    dispose,
    flush,
  };
}
