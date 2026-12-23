// Client user-data sync composition root (ADR-030 app-wiring slice 2,
// Task 10). Wires BackendServices (session/transport/deviceId + the login
// registration gate) to @omp/userdata (UserDataStore + SyncEngine) and owns
// the logout drain: stop -> await idle -> best-effort final push -> count
// outbox -> clear the database (empty) or keep it for backup export
// (unpushed). Fail-safe: start/logout errors are recorded in getSyncError()
// and never block login/logout.
// Chromium 53 baseline: no async/await, no optional chaining, no nullish
// coalescing, no object spread — explicit .then/.catch chains only
// (repo rule + backend.ts precedent).

import type { ExportBundle, SyncApi, SyncTriggerReason } from '@omp/userdata';
import {
  UserDataStore,
  SyncEngine,
  createUuid7,
  deleteUserDataDatabase,
  userDataDatabaseName,
} from '@omp/userdata';
import { APP_VERSION } from '../version';
import { appRandomSource } from '../session/csprng';
import type { BackendServices } from './backend';

/** Outcome of the pre-logout drain (design §6.2). */
export type LogoutOutcome =
  | { state: 'cleared' }
  | { state: 'unpushed'; count?: number };

/** Minimal sync-round result for the engine seam. The service itself reads
 *  no sync result (the final logout push is best-effort), but the seam needs
 *  a typed contract; SyncEngine.syncOnce satisfies it structurally. */
export interface SyncResultLike {
  ok: boolean;
  error: string | null;
}

/** Structural view of UserDataStore the service drives (store.ts: init/close/
 *  countOutbox/exportAll). The real class is structurally assignable. */
export interface StoreSeam {
  init(accountId: string): Promise<void>;
  close(): void;
  countOutbox(): Promise<number>;
  exportAll(): Promise<ExportBundle>;
}

/** Structural view of SyncEngine the service drives (engine.ts). */
export interface EngineSeam {
  start(): void;
  stop(): void;
  syncOnce(reason?: SyncTriggerReason): Promise<SyncResultLike>;
  awaitIdle(): Promise<void>;
}

/** Transport the engine drives: services.transport (UserDataTransport
 *  extends SyncApi, userdata-transport client.ts:43). */
export type SyncApiSeam = SyncApi;

/** Engine options the service passes (SyncEngineOptions subset). */
export interface EngineOptsSeam {
  deviceId: string;
  clientVersion?: string;
}

/** Test seams (design §9: injected factories, no vi.mock, no
 *  fake-indexeddb). Production defaults are the real UserDataStore/
 *  SyncEngine/deleteUserDataDatabase. */
export interface UserDataSyncSeams {
  openStore(accountId: string, factory: IDBFactory): Promise<StoreSeam>;
  createEngine(store: StoreSeam, api: SyncApiSeam, opts: EngineOptsSeam): EngineSeam;
  deleteDatabase(name: string): Promise<void>;
}

export interface UserDataSyncServices {
  start(reason: SyncTriggerReason): void;
  handleLogout(): Promise<LogoutOutcome>;
  exportBackup(): Promise<string>;
  getSyncError(): Error | null;
}

export interface CreateUserDataSyncOptions {
  services: BackendServices;
  /** IDBFactory; default — bare `indexedDB` with a typeof guard (globalThis
   *  does NOT exist in Chromium 53). Absent -> fail-safe syncError recorded,
   *  sync disabled, login NOT blocked. */
  factory?: IDBFactory;
  /** Semver for SyncEngineOptions.clientVersion; default computed from
   *  APP_VERSION (design §8): strip leading 'v', validate bare semver,
   *  else undefined (legacy: X-Client-Version not sent). */
  clientVersion?: string;
  seams?: UserDataSyncSeams;
}

/** Strips a leading 'v' and validates bare semver; anything else ->
 *  undefined (legacy: the version header is not sent). Exported for tests. */
export function resolveClientVersion(version: string): string | undefined {
  const bare = version.charAt(0) === 'v' ? version.slice(1) : version;
  return /^\d+\.\d+\.\d+$/.test(bare) ? bare : undefined;
}

function defaultFactory(): IDBFactory | undefined {
  // Bare indexedDB: globalThis is NOT available in Chromium 53.
  return typeof indexedDB !== 'undefined' ? indexedDB : undefined;
}

function toError(error: unknown, fallback: string): Error {
  return error instanceof Error ? error : new Error(fallback);
}

export function createUserDataSync(
  opts: CreateUserDataSyncOptions,
): UserDataSyncServices {
  const services = opts.services;
  const factory = opts.factory !== undefined ? opts.factory : defaultFactory();
  const clientVersion = resolveClientVersion(
    opts.clientVersion !== undefined ? opts.clientVersion : APP_VERSION,
  );
  // One uuid7 generator per service, fed by the shared app CSPRNG (R2):
  // the module defaults (crypto.randomUUID / defaultUuid7 via globalThis)
  // are NOT Chromium 53-safe, so randomId/uuidProvider are injected.
  const uuid7 = createUuid7({ randomSource: appRandomSource });

  const seams: UserDataSyncSeams =
    opts.seams !== undefined
      ? opts.seams
      : {
          openStore(
            accountId: string,
            idbFactory: IDBFactory,
          ): Promise<UserDataStore> {
            const store = new UserDataStore({
              factory: idbFactory,
              randomId: uuid7,
              uuidProvider: uuid7,
            });
            return store.init(accountId).then(
              () => store,
              (error: unknown) => {
                // Failed init: do not leak the half-open store.
                store.close();
                throw error;
              },
            );
          },
          createEngine(
            store: StoreSeam,
            api: SyncApiSeam,
            engineOpts: EngineOptsSeam,
          ): SyncEngine {
            // Production openStore always returns a real UserDataStore;
            // the seam type is structural, the constructor needs the class.
            return new SyncEngine(
              store as unknown as UserDataStore,
              api,
              engineOpts,
            );
          },
          deleteDatabase(name: string): Promise<void> {
            return deleteUserDataDatabase(name);
          },
        };

  let storeRef: StoreSeam | undefined;
  let engineRef: EngineSeam | undefined;
  let startedAccountId: string | null = null;
  let startInFlight = false;
  let syncError: Error | null = null;

  function resetEngineState(): void {
    startedAccountId = null;
    engineRef = undefined;
    startInFlight = false;
  }

  function start(reason: SyncTriggerReason): void {
    // R3: the in-flight guard is set SYNCHRONOUSLY here, before any
    // await/then; a concurrent start() coalesces onto this one (no-op).
    if (startInFlight) {
      return;
    }
    const session = services.session.get();
    if (session === null) {
      return; // logged out: nothing to start
    }
    const accountId = session.accountId;
    if (startedAccountId === accountId && engineRef !== undefined) {
      return; // already started for this account (dual start paths)
    }
    startInFlight = true;
    let pendingStore: StoreSeam | undefined;
    let pendingEngine: EngineSeam | undefined;
    // The gate wait is invoked INSIDE the .then chain: a synchronous throw
    // becomes a rejection handled by the .catch below, so start() never
    // throws and startInFlight is always reset (R3 invariant).
    Promise.resolve()
      .then(() => services.waitForLoginRegistration())
      .then(() => {
        if (services.getRegistrationError() !== null) {
          // Registration error (incl. 409) is owned by backend services;
          // no sync, retry on the next start/login. Not a service error.
          startInFlight = false;
          return;
        }
        // Leftover store from an unpushed logout: break the old connections
        // before opening again (design §6.1 step 4).
        if (storeRef !== undefined) {
          storeRef.close();
          storeRef = undefined;
        }
        if (factory === undefined) {
          syncError = new Error(
            'userDataSync: IndexedDB is unavailable; user-data sync is disabled',
          );
          startInFlight = false;
          return;
        }
        return seams
          .openStore(accountId, factory)
          .then((opened) => {
            pendingStore = opened;
            let engine: EngineSeam;
            try {
              engine = seams.createEngine(opened, services.transport, {
                deviceId: services.deviceId.get(),
                clientVersion: clientVersion,
              });
            } catch (error: unknown) {
              opened.close();
              pendingStore = undefined;
              throw error;
            }
            pendingEngine = engine;
            storeRef = opened;
            engineRef = engine;
            startedAccountId = accountId;
            startInFlight = false;
            engine.start();
            void engine.syncOnce(reason);
          });
      })
      .catch((error: unknown) => {
        // Any failure (gate wait, openStore/init, createEngine, engine.start):
        // record, drop partial state, allow retry; login is NEVER blocked.
        syncError = toError(error, 'userDataSync: sync start failed');
        if (pendingStore !== undefined) {
          pendingStore.close();
        }
        if (pendingEngine !== undefined) {
          pendingEngine.stop();
        }
        storeRef = undefined;
        engineRef = undefined;
        resetEngineState();
      });
  }

  function handleLogout(): Promise<LogoutOutcome> {
    // Called BEFORE services.logout() while the token is still alive.
    // Never throws: every failure is recorded and yields a conservative
    // outcome (fail-safe slice 1).
    const engine = engineRef;
    const store = storeRef;
    const accountId = startedAccountId;
    if (engine === undefined || store === undefined || accountId === null) {
      // start never completed (failed / not attempted): nothing to drain.
      // A leftover store (unpushed logout, engine already reset) is closed,
      // not leaked; fail-safe: a throwing close() is ignored.
      if (storeRef !== undefined) {
        try {
          storeRef.close();
        } catch (closeError: unknown) {
          void closeError;
        }
        storeRef = undefined;
      }
      resetEngineState();
      return Promise.resolve({ state: 'cleared' });
    }
    // stop()/awaitIdle() run INSIDE the .then chain: a synchronous throw
    // becomes a rejection handled by the .catch below, so handleLogout()
    // never throws (never-throws invariant).
    return Promise.resolve()
      .then(() => {
        engine.stop();
        return engine.awaitIdle();
      })
      .then(() => engine.syncOnce('manual'))
      .then(() => store.countOutbox())
      .then((count: number): Promise<LogoutOutcome> => {
        if (count === 0) {
          store.close();
          storeRef = undefined;
          resetEngineState();
          // R1: explicit database name — deleteUserDataDatabase takes a
          // REQUIRED name (no default in the module).
          return seams
            .deleteDatabase(userDataDatabaseName(accountId))
            .then(
              (): LogoutOutcome => ({ state: 'cleared' }),
              (error: unknown) => {
                // blocked / delete failure: the database stays (conservative,
                // design §10); logout proceeds regardless.
                syncError = toError(error, 'userDataSync: database delete failed');
                return { state: 'cleared' };
              },
            );
        }
        // Unpushed remainder: keep DB + store (exportBackup needs the
        // store); reset engine state; the next start() closes the leftover.
        resetEngineState();
        return Promise.resolve({ state: 'unpushed', count: count });
      })
      .catch((error: unknown) => {
        // Any step failure (stop/awaitIdle/syncOnce/countOutbox, incl.
        // synchronous throws): record; conservative outcome without a count
        // (UI renders the counter only when present).
        syncError = toError(error, 'userDataSync: logout drain failed');
        return { state: 'unpushed' };
      });
  }

  function exportBackup(): Promise<string> {
    const store = storeRef;
    if (store === undefined) {
      // Direct reject: the export path does not write syncError.
      return Promise.reject(new Error('exportBackup: store is not initialized'));
    }
    return store.exportAll().then((bundle: ExportBundle) =>
      JSON.stringify(bundle, null, 2),
    );
  }

  return {
    start: start,
    handleLogout: handleLogout,
    exportBackup: exportBackup,
    getSyncError(): Error | null {
      return syncError;
    },
  };
}
