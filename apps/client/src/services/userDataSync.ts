// Client user-data sync composition root (ADR-030 app-wiring slice 2,
// Task 10). Wires BackendServices (session/transport/deviceId + the login
// registration gate) to @omp/userdata (UserDataStore + SyncEngine) and owns
// the logout drain: stop -> await idle -> best-effort final push -> count
// outbox -> clear the database (empty) or keep it for backup export
// (unpushed). Fail-safe: start/logout errors are recorded in getSyncError()
// and never block login/logout. start()/handleLogout() use a generation
// counter: logout (or an account switch) invalidates any pending start
// chain at its checkpoints, so it can never reopen a just-cleared DB or
// pair stores with the wrong account (Greptile PR #69).
// Chromium 53 baseline: no async/await, no optional chaining, no nullish
// coalescing, no object spread — explicit .then/.catch chains only
// (repo rule + backend.ts precedent).

import type { ExportBundle, SyncApi, SyncTriggerReason } from '@omp/userdata';
import {
  UserDataStore,
  SyncEngine,
  createUuid4,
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
  // ID generators fed by the shared app CSPRNG (R2): the module defaults
  // (crypto.randomUUID / defaultUuid7 via globalThis) are NOT Chromium 53-
  // safe. uuid7 -> entity ids (uuidProvider, ADR-030 D4.1); uuid4 -> outbox
  // operation ids (randomId) — ADR-030 Q4 keeps opIds v4 (sortability is not
  // needed for outbox ops). Both injected, both CSPRNG-fed.
  const uuid7 = createUuid7({ randomSource: appRandomSource });
  const uuid4 = createUuid4({ randomSource: appRandomSource });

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
              randomId: uuid4,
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
  let pendingAccountId: string | null = null;
  let startGeneration = 0;
  let syncError: Error | null = null;

  function resetEngineState(): void {
    startedAccountId = null;
    engineRef = undefined;
    startInFlight = false;
    pendingAccountId = null;
  }

  function start(reason: SyncTriggerReason): void {
    // R3 + generation (Greptile PR #69): everything up to the first await
    // is synchronous. The session is re-read FIRST: a start() after logout
    // finds no session and no-ops. An in-flight chain for the SAME account
    // coalesces (no-op). An account switch while a chain is in flight bumps
    // startGeneration: the stale chain aborts at its checkpoints WITHOUT
    // touching the shared flags, and the new call takes ownership. Logout
    // bumps startGeneration too, so a chain parked at the gate can never
    // reopen a just-cleared DB or pair a stale store with another
    // account's token (the transport reads the token per-request).
    const session = services.session.get();
    if (session === null) {
      return; // logged out: nothing to start
    }
    const accountId = session.accountId;
    if (startedAccountId === accountId && engineRef !== undefined) {
      return; // already started for this account (dual start paths)
    }
    if (startInFlight && pendingAccountId === accountId) {
      return; // coalesced onto the in-flight chain (same account)
    }
    if (startInFlight) {
      startGeneration += 1; // invalidate the stale in-flight chain
    } else {
      startInFlight = true;
    }
    pendingAccountId = accountId;
    const generation = startGeneration;
    let pendingStore: StoreSeam | undefined;
    let pendingEngine: EngineSeam | undefined;
    // The gate wait is invoked INSIDE the .then chain: a synchronous throw
    // becomes a rejection handled by the .catch below, so start() never
    // throws and the in-flight flag is always released (R3 invariant).
    Promise.resolve()
      .then(() => services.waitForLoginRegistration())
      .then(() => {
        // Checkpoint: superseded (logout or account-switch bump) — the new
        // owner controls the flags; do NOT touch them.
        if (generation !== startGeneration) {
          return;
        }
        // Session recheck: a logout/account switch during the gate wait
        // must not reopen the old account's DB with the live token.
        const current = services.session.get();
        if (current === null || current.accountId !== accountId) {
          startInFlight = false;
          pendingAccountId = null;
          return;
        }
        if (services.getRegistrationError() !== null) {
          // Registration error (incl. 409) is owned by backend services;
          // no sync, retry on the next start/login. Not a service error.
          startInFlight = false;
          pendingAccountId = null;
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
          pendingAccountId = null;
          return;
        }
        return seams
          .openStore(accountId, factory)
          .then((opened) => {
            // Checkpoint: superseded mid-open — drop the opened store, do
            // NOT assign storeRef/engineRef/pendingStore.
            if (generation !== startGeneration) {
              opened.close();
              return;
            }
            const current = services.session.get();
            if (current === null || current.accountId !== accountId) {
              opened.close();
              startInFlight = false;
              pendingAccountId = null;
              return;
            }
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
        // Checkpoint: a superseded chain must not clobber the new owner's
        // flags/state.
        if (generation !== startGeneration) {
          return;
        }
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
    // Invalidate any pending start chain FIRST (Greptile PR #69): a logout
    // during the gate wait must not let the chain reopen the just-cleared
    // DB or start an engine with the live token.
    startGeneration += 1;
    const generation = startGeneration;
    const engine = engineRef;
    const store = storeRef;
    const accountId = startedAccountId;
    if (engine === undefined || store === undefined || accountId === null) {
      // start never completed (failed / not attempted): nothing to drain.
      // A retained store (previous unpushed logout / blocked-delete reopen)
      // MUST NOT be reported as cleared (CodeRabbit PR #69): keep it for the
      // backup export and return the conservative 'unpushed' outcome (no
      // count — unknown); the next start() closes the leftover (design §6.1
      // step 4). Fail-safe: reset engine state; there is nothing to close.
      resetEngineState();
      if (storeRef !== undefined) {
        return Promise.resolve({ state: 'unpushed' } as LogoutOutcome);
      }
      return Promise.resolve({ state: 'cleared' } as LogoutOutcome);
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
              (error: unknown): Promise<LogoutOutcome> => {
                // Blocked/failed delete (Greptile PR #69): per the IndexedDB
                // spec, a blocked delete is QUEUED — NOT cancelled — and
                // completes once blocking connections close. Conservative
                // outcome: record the error, reopen a store so the user can
                // save a backup BEFORE any queued delete wipes the DB; the
                // reopened connection also blocks the queued delete until it
                // closes (coordination — do NOT close it during the flow).
                // No count: the count was 0 at check time; another tab may
                // have added rows since — unknown. resetEngineState() above
                // already cleared startedAccountId, so the next start()
                // closes this leftover store (design §6.1 step 4).
                syncError = toError(
                  error,
                  'userDataSync: database delete failed',
                );
                if (factory !== undefined) {
                  return seams.openStore(accountId, factory).then(
                    (reopened: StoreSeam): LogoutOutcome => {
                      storeRef = reopened;
                      return { state: 'unpushed' } as LogoutOutcome;
                    },
                    (reopenError: unknown): LogoutOutcome => {
                      syncError = toError(
                        reopenError,
                        'userDataSync: backup store reopen failed',
                      );
                      return { state: 'unpushed' } as LogoutOutcome;
                    },
                  );
                }
                return Promise.resolve({ state: 'unpushed' } as LogoutOutcome);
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
        // (UI renders the counter only when present). Also reset the engine
        // state (Greptile PR #69): otherwise engineRef/startedAccountId keep
        // pointing at a STOPPED engine and a same-account re-login early-
        // returns at the already-started check, leaving sync dead.
        // resetEngineState() does NOT touch storeRef, so the unpushed
        // backup export keeps working. Generation guard: nothing bumps
        // during the drain, but be defensive.
        syncError = toError(error, 'userDataSync: logout drain failed');
        if (generation === startGeneration) {
          resetEngineState();
        }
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
