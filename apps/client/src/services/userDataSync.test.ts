// Client user-data sync composition root tests (ADR-030 app-wiring slice 2,
// Task 10). Fake seams only: no vi.mock, no fake-indexeddb (design §9).
// Chromium 53 baseline: promise .then chains, no async/await, no optional
// chaining, no nullish coalescing, no object spread.
import { describe, expect, it } from 'vitest';
import type { ExportBundle, SyncApi, SyncTriggerReason } from '@omp/userdata';
import type { BackendServices } from './backend';
import {
  createUserDataSync,
  resolveClientVersion,
  type EngineOptsSeam,
  type EngineSeam,
  type StoreSeam,
  type SyncResultLike,
  type UserDataSyncSeams,
} from './userDataSync';

// Flushes pending microtasks (the service internals are .then chains).
function tick(): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

// A deferred promise with an exported resolve handle: parks a seam call
// until the test releases it (race regression tests).
function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolveHandle: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    resolveHandle = resolve;
  });
  return { promise: promise, resolve: () => resolveHandle() };
}

// A stand-in IDBFactory: the fake openStore seam never touches it, it is
// only recorded/passed through.
const factory = {} as IDBFactory;

// Shared ordered event log: every seam call pushes one marker string, so the
// drain/reopen cases can pin SEQUENCING (not just counts) of the calls.
type EventLog = string[];

interface StoreSeamCalls {
  initAccountIds: string[];
  closeCount: number;
  countOutboxCount: number;
  exportAllCount: number;
  releaseDeviceHoldsCount: number;
}

interface StoreSeamOptions {
  countOutboxResult?: number;
  countOutboxError?: Error;
  releaseDeviceHoldsError?: Error;
  /** Deferred release: the fake returns this promise; the test resolves it
   *  to verify startup WAITS for the sweep before creating the engine. */
  releaseDeviceHoldsDeferred?: { promise: Promise<number>; resolve: (v: number) => void };
  /** Queue of deferred releases: each call shifts the next one, for tests
   *  that interleave two startups (account A and B). */
  releaseDeviceHoldsQueue?: Array<{ promise: Promise<number>; resolve: (v: number) => void }>;
}

function makeStoreSeam(events: EventLog, options?: StoreSeamOptions): {
  seam: StoreSeam;
  calls: StoreSeamCalls;
} {
  const calls: StoreSeamCalls = {
    initAccountIds: [],
    closeCount: 0,
    countOutboxCount: 0,
    exportAllCount: 0,
    releaseDeviceHoldsCount: 0,
  };
  const bundle: ExportBundle = {
    format: 'omp-userdata-export',
    schemaVersion: 1,
    exportedAt: 0,
    stores: {},
  };
  const seam: StoreSeam = {
    init(accountId: string): Promise<void> {
      calls.initAccountIds.push(accountId);
      events.push('store:init');
      return Promise.resolve();
    },
    close(): void {
      calls.closeCount += 1;
      events.push('store:close');
    },
    countOutbox(): Promise<number> {
      calls.countOutboxCount += 1;
      events.push('store:countOutbox');
      if (options !== undefined && options.countOutboxError !== undefined) {
        return Promise.reject(options.countOutboxError);
      }
      const result = options === undefined ? undefined : options.countOutboxResult;
      return Promise.resolve(result === undefined ? 0 : result);
    },
    exportAll(): Promise<ExportBundle> {
      calls.exportAllCount += 1;
      events.push('store:exportAll');
      return Promise.resolve(bundle);
    },
    releaseDeviceHolds(): Promise<number> {
      calls.releaseDeviceHoldsCount += 1;
      events.push('store:releaseDeviceHolds');
      if (
        options !== undefined &&
        options.releaseDeviceHoldsError !== undefined
      ) {
        const err = options.releaseDeviceHoldsError;
        // One-shot: consumed, so a later start can succeed (stale-error test).
        delete (options as { releaseDeviceHoldsError?: Error })
          .releaseDeviceHoldsError;
        return Promise.reject(err);
      }
      if (
        options !== undefined &&
        options.releaseDeviceHoldsDeferred !== undefined
      ) {
        return options.releaseDeviceHoldsDeferred.promise;
      }
      if (
        options !== undefined &&
        options.releaseDeviceHoldsQueue !== undefined &&
        options.releaseDeviceHoldsQueue.length > 0
      ) {
        const entry = options.releaseDeviceHoldsQueue.shift();
        return entry !== undefined
          ? entry.promise
          : Promise.resolve(0);
      }
      return Promise.resolve(0);
    },
  };
  return { seam, calls };
}

interface EngineSeamCalls {
  startCount: number;
  stopCount: number;
  syncReasons: Array<SyncTriggerReason | undefined>;
  awaitIdleCount: number;
}

function makeEngineSeam(events: EventLog): {
  seam: EngineSeam;
  calls: EngineSeamCalls;
} {
  const calls: EngineSeamCalls = {
    startCount: 0,
    stopCount: 0,
    syncReasons: [],
    awaitIdleCount: 0,
  };
  const seam: EngineSeam = {
    start(): void {
      calls.startCount += 1;
      events.push('engine:start');
    },
    stop(): void {
      calls.stopCount += 1;
      events.push('engine:stop');
    },
    syncOnce(reason?: SyncTriggerReason): Promise<SyncResultLike> {
      calls.syncReasons.push(reason);
      events.push('engine:syncOnce:' + String(reason));
      return Promise.resolve({ ok: true, error: null });
    },
    awaitIdle(): Promise<void> {
      calls.awaitIdleCount += 1;
      events.push('engine:awaitIdle');
      return Promise.resolve();
    },
  };
  return { seam, calls };
}

interface ServicesOptions {
  accountId?: string;
  registrationError?: Error;
  /** Mutable registration-error holder: getRegistrationError reads this, so
   *  a test can fail the registration only for the SECOND account. */
  registrationErrorHolder?: { err: Error | null };
  /** DEFERRED registration gate: waitForLoginRegistration() returns this
   *  promise; resolve it to release the gate (race regression tests). */
  registration?: Promise<void>;
  /** Account-id holder: the session getter reads this, so a test can switch
   *  accounts mid-flight (mutate holder.accountId). */
  accountHolder?: { accountId: string };
}

function makeServices(options?: ServicesOptions): BackendServices {
  const accountId =
    options !== undefined && options.accountId !== undefined
      ? options.accountId
      : 'acc-1';
  const accountHolder =
    options !== undefined && options.accountHolder !== undefined
      ? options.accountHolder
      : { accountId: accountId };
  const registration =
    options !== undefined ? options.registration : undefined;
  const registrationErrorHolder =
    options !== undefined && options.registrationErrorHolder !== undefined
      ? options.registrationErrorHolder
      : {
          err:
            options !== undefined && options.registrationError !== undefined
              ? options.registrationError
              : null,
        };
  const services = {
    session: {
      get(): { token: string; accountId: string } | null {
        return { token: 't', accountId: accountHolder.accountId };
      },
    },
    transport: {},
    deviceId: {
      get(): string {
        return 'dev-1';
      },
    },
    waitForLoginRegistration(): Promise<void> {
      return registration !== undefined ? registration : Promise.resolve();
    },
    getRegistrationError(): Error | null {
      return registrationErrorHolder.err;
    },
  };
  return services as unknown as BackendServices;
}

interface SeamsOptions {
  store: { seam: StoreSeam; calls: StoreSeamCalls };
  engine: { seam: EngineSeam; calls: EngineSeamCalls };
  openStoreError?: Error;
  createEngineError?: Error;
  deleteError?: Error;
  /** DEFERRED gate parked INSIDE openStore (after init, before the seam is
   *  handed over): resolve to let the open complete (race regression). */
  openStoreGate?: Promise<void>;
  /** openStore returns a DISTINCT wrapper seam per call (real UserDataStore
   *  instances are per-open): needed by tests whose ownership guard compares
   *  pendingStore identity across two interleaved startups. */
  distinctStores?: boolean;
}

function makeSeams(events: EventLog, options: SeamsOptions): {
  seams: UserDataSyncSeams;
  openStoreCalls: Array<{ accountId: string; factory: IDBFactory }>;
  createEngineCalls: EngineOptsSeam[];
  deleteCalls: string[];
} {
  const openStoreCalls: Array<{ accountId: string; factory: IDBFactory }> = [];
  const createEngineCalls: EngineOptsSeam[] = [];
  const deleteCalls: string[] = [];
  const seams: UserDataSyncSeams = {
    openStore(accountId: string, idbFactory: IDBFactory): Promise<StoreSeam> {
      openStoreCalls.push({ accountId: accountId, factory: idbFactory });
      if (options.openStoreError !== undefined) {
        return Promise.reject(options.openStoreError);
      }
      // Mirrors the production default: openStore owns store.init().
      const opened = options.store.seam
        .init(accountId)
        .then((): StoreSeam => {
          if (options.distinctStores !== true) {
            return options.store.seam;
          }
          // Distinct wrapper per open: identity distinguishes interleaved
          // startups; every method delegates to the shared fake.
          const shared = options.store.seam;
          return {
            init(): Promise<void> {
              return Promise.resolve();
            },
            close(): void {
              shared.close();
            },
            countOutbox(): Promise<number> {
              return shared.countOutbox();
            },
            exportAll(): Promise<ExportBundle> {
              return shared.exportAll();
            },
            releaseDeviceHolds(): Promise<number> {
              return shared.releaseDeviceHolds();
            },
          };
        });
      if (options.openStoreGate !== undefined) {
        return options.openStoreGate.then(() => opened);
      }
      return opened;
    },
    createEngine(
      store: StoreSeam,
      api: SyncApi,
      opts: EngineOptsSeam,
    ): EngineSeam {
      createEngineCalls.push(opts);
      events.push('engine:create');
      if (options.createEngineError !== undefined) {
        throw options.createEngineError;
      }
      return options.engine.seam;
    },
    deleteDatabase(name: string): Promise<void> {
      deleteCalls.push(name);
      events.push('deleteDb:' + name);
      if (options.deleteError !== undefined) {
        return Promise.reject(options.deleteError);
      }
      return Promise.resolve();
    },
  };
  return { seams, openStoreCalls, createEngineCalls, deleteCalls };
}

describe('createUserDataSync', () => {
  it('registration gate: a registration error blocks start without a service error', () => {
    const events: string[] = [];
    const services = makeServices({
      registrationError: new Error('device_account_conflict'),
    });
    const seams = makeSeams(events, {
      store: makeStoreSeam(events),
      engine: makeEngineSeam(events),
    });
    const sync = createUserDataSync({ services, factory, seams: seams.seams });
    sync.start('app-start');
    return tick().then(() => {
      expect(seams.openStoreCalls).toHaveLength(0);
      expect(seams.createEngineCalls).toHaveLength(0);
      // The error lives in backend services, not in the sync service.
      expect(sync.getSyncError()).toBe(null);
    });
  });

  it('device hold release runs only after the registration gate and survives a release failure', () => {
    const events: string[] = [];
    const engine = makeEngineSeam(events);
    const store = makeStoreSeam(events, {
      releaseDeviceHoldsError: new Error('release failed'),
    });
    const seams = makeSeams(events, { store: store, engine: engine });
    const sync = createUserDataSync({
      services: makeServices(),
      factory,
      seams: seams.seams,
    });
    sync.start('app-start');
    return tick().then(() => {
      // Registration gate passed: the release ran exactly once, before the
      // engine started (ordering pinned by the drain test above).
      expect(store.calls.releaseDeviceHoldsCount).toBe(1);
      expect(events.indexOf('store:releaseDeviceHolds')).toBeGreaterThan(-1);
      // Fail-safe: a release failure is recorded as syncError but does NOT
      // block startup — engine created and started anyway.
      expect(seams.createEngineCalls).toHaveLength(1);
      expect(engine.calls.startCount).toBe(1);
      expect(sync.getSyncError()).not.toBe(null);
      expect(String(sync.getSyncError())).toContain('release failed');
    });
  });

  it('startup waits for the hold sweep to settle before creating the engine', () => {
    // CodeRabbit PR #73: the tests above pass even fire-and-forget (they
    // check invocation order, not settlement). A deferred release pins the
    // real contract: engine creation waits until the sweep SETTLES.
    const events: string[] = [];
    const engine = makeEngineSeam(events);
    const gate: { promise: Promise<number>; resolve: (v: number) => void } = (() => {
      let resolveHandle: (v: number) => void = () => undefined;
      const promise = new Promise<number>((resolve) => {
        resolveHandle = resolve;
      });
      return { promise: promise, resolve: (v: number) => resolveHandle(v) };
    })();
    const store = makeStoreSeam(events, {
      releaseDeviceHoldsDeferred: {
        promise: gate.promise,
        resolve: gate.resolve,
      },
    });
    const seams = makeSeams(events, { store: store, engine: engine });
    const sync = createUserDataSync({
      services: makeServices(),
      factory,
      seams: seams.seams,
    });
    sync.start('app-start');
    return tick().then(() => {
      // Sweep invoked but still pending: NO engine yet.
      expect(store.calls.releaseDeviceHoldsCount).toBe(1);
      expect(seams.createEngineCalls).toHaveLength(0);
      expect(events.indexOf('engine:create')).toBe(-1);
      gate.resolve(1);
      return tick();
    }).then(() => {
      // Settled: startup proceeds — engine created and started.
      expect(seams.createEngineCalls).toHaveLength(1);
      expect(engine.calls.startCount).toBe(1);
      expect(sync.getSyncError()).toBe(null);
    });
  });

  it('logout during the hold sweep reports unpushed without export availability', () => {
    const events: string[] = [];
    const engine = makeEngineSeam(events);
    const gate: { promise: Promise<number>; resolve: (v: number) => void } = (() => {
      let resolveHandle: (v: number) => void = () => undefined;
      const promise = new Promise<number>((resolve) => {
        resolveHandle = resolve;
      });
      return { promise: promise, resolve: (v: number) => resolveHandle(v) };
    })();
    const store = makeStoreSeam(events, {
      releaseDeviceHoldsDeferred: {
        promise: gate.promise,
        resolve: gate.resolve,
      },
    });
    const seams = makeSeams(events, { store: store, engine: engine });
    const sync = createUserDataSync({
      services: makeServices(),
      factory,
      seams: seams.seams,
    });
    sync.start('app-start');
    return tick().then(() => {
      // Sweep pending: pendingStore owns the DB, storeRef/engineRef unset.
      expect(store.calls.releaseDeviceHoldsCount).toBe(1);
      expect(store.calls.closeCount).toBe(0);
      return sync.handleLogout().then((outcome) => {
        // NOT 'cleared': the opening store may hold unpushed data.
        expect(outcome).toEqual({
          state: 'unpushed',
          exportAvailable: false,
        });
        expect(sync.getSyncError()).toBe(null);
        // Superseded continuation drops the pending store WITHOUT deleting.
        gate.resolve(1);
        return tick();
      }).then(() => {
        expect(store.calls.closeCount).toBe(1);
        expect(seams.createEngineCalls).toHaveLength(0);
      });
    });
  });

  it('a successful start for a new account clears a stale syncError', () => {
    // CodeRabbit PR #73: the syncError survives account changes; account B
    // must not see account A's failure. The fake's release error is
    // one-shot, so A's start fails and B's start succeeds cleanly.
    const events: string[] = [];
    const engine = makeEngineSeam(events);
    const holder = { accountId: 'acc-1' };
    const store = makeStoreSeam(events, {
      releaseDeviceHoldsError: new Error('release failed'),
    });
    const seams = makeSeams(events, { store: store, engine: engine });
    const sync = createUserDataSync({
      services: makeServices({ accountHolder: holder }),
      factory,
      seams: seams.seams,
    });
    sync.start('app-start');
    return tick().then(() => {
      expect(sync.getSyncError()).not.toBe(null);
      // Account B signs in: the fresh start supersedes the stale error.
      holder.accountId = 'acc-2';
      sync.start('account-login');
      return tick();
    }).then(() => {
      // B's start ran its own sweep (the fake's error was one-shot) and the
      // fresh start cleared the stale error for the new account. (Engine
      // lifecycle across an account switch without logout is pre-existing
      // behavior, outside this batch's scope.)
      expect(store.calls.releaseDeviceHoldsCount).toBe(2);
      expect(sync.getSyncError()).toBe(null);
    });
  });

  it('a failed registration for account B still clears the stale syncError', () => {
    // CodeRabbit PR #73 round 2: the stale-error clear must happen BEFORE
    // the registration-error early return — account B with a 409 must not
    // see account A's release failure.
    const events: string[] = [];
    const engine = makeEngineSeam(events);
    const holder = { accountId: 'acc-1' };
    const regHolder = { err: null as Error | null };
    const store = makeStoreSeam(events, {
      releaseDeviceHoldsError: new Error('release failed'),
    });
    const seams = makeSeams(events, { store: store, engine: engine });
    const sync = createUserDataSync({
      services: makeServices({
        accountHolder: holder,
        registrationErrorHolder: regHolder,
      }),
      factory,
      seams: seams.seams,
    });
    sync.start('app-start');
    return tick().then(() => {
      expect(sync.getSyncError()).not.toBe(null);
      // Account B signs in and its registration FAILS: the stale error was
      // already cleared at the session checkpoint (before the early return),
      // and the registration error itself is backend-owned.
      holder.accountId = 'acc-2';
      regHolder.err = new Error('device_account_conflict');
      sync.start('account-login');
      return tick();
    }).then(() => {
      expect(sync.getSyncError()).toBe(null);
      // B's sync is deferred until re-pairing: no NEW engine was created
      // (the one running engine is account A's fail-safe startup, which
      // continued past the release failure by design).
      expect(seams.createEngineCalls).toHaveLength(1);
      expect(engine.calls.startCount).toBe(1);
    });
  });

  it('startup ownership handoff clears the pending markers (no false unpushed)', () => {
    // Greptile PR #73: after a successful publish the pendingStore marker
    // must be cleared — otherwise a LATER logout (after a 'cleared' logout
    // deleted the DB and a registration-failed re-login) would see the
    // stale closed store and report a false 'unpushed'.
    const events: string[] = [];
    const engine = makeEngineSeam(events);
    const holder = { accountId: 'acc-1' };
    const gate: { promise: Promise<number>; resolve: (v: number) => void } = (() => {
      let resolveHandle: (v: number) => void = () => undefined;
      const promise = new Promise<number>((resolve) => {
        resolveHandle = resolve;
      });
      return { promise: promise, resolve: (v: number) => resolveHandle(v) };
    })();
    const store = makeStoreSeam(events, {
      releaseDeviceHoldsDeferred: {
        promise: gate.promise,
        resolve: gate.resolve,
      },
    });
    const seams = makeSeams(events, { store: store, engine: engine });
    const sync = createUserDataSync({
      services: makeServices({ accountHolder: holder }),
      factory,
      seams: seams.seams,
    });
    sync.start('app-start');
    return tick().then(() => {
      gate.resolve(1);
      return tick();
    }).then(() => {
      // Published: engine started for acc-1.
      expect(engine.calls.startCount).toBe(1);
      // Clean logout: empty outbox -> drained -> DB deleted -> 'cleared'.
      return sync.handleLogout().then((outcome) => {
        expect(outcome).toEqual({ state: 'cleared' });
        return null;
      });
    }).then(() => {
      // Registration for the next sign-in FAILS (pending re-pairing): the
      // start never opens a store, and the logout must be 'cleared' (no
      // stale pending marker).
      holder.accountId = 'acc-2';
      const regHolder = { err: new Error('device_account_conflict') as Error | null };
      const sync2 = createUserDataSync({
        services: makeServices({
          accountHolder: holder,
          registrationErrorHolder: regHolder,
        }),
        factory,
        seams: makeSeams(events, {
          store: makeStoreSeam(events),
          engine: makeEngineSeam(events),
        }).seams,
      });
      sync2.start('account-login');
      return tick().then(() => {
        return sync2.handleLogout().then((outcome) => {
          expect(outcome).toEqual({ state: 'cleared' });
        });
      });
    });
  });

  it('a stale sweep does not hide a newer startup pending store', () => {
    // Greptile PR #73: A's superseded continuation must clear the shared
    // pendingStore ONLY if it still points at A's store — otherwise it
    // would hide B's pending store and B's logout would report 'cleared'
    // while B's sweep is still in flight.
    const events: string[] = [];
    const engine = makeEngineSeam(events);
    const holder = { accountId: 'acc-1' };
    const gateA: { promise: Promise<number>; resolve: (v: number) => void } = (() => {
      let resolveHandle: (v: number) => void = () => undefined;
      const promise = new Promise<number>((resolve) => {
        resolveHandle = resolve;
      });
      return { promise: promise, resolve: (v: number) => resolveHandle(v) };
    })();
    const gateB: { promise: Promise<number>; resolve: (v: number) => void } = (() => {
      let resolveHandle: (v: number) => void = () => undefined;
      const promise = new Promise<number>((resolve) => {
        resolveHandle = resolve;
      });
      return { promise: promise, resolve: (v: number) => resolveHandle(v) };
    })();
    const store = makeStoreSeam(events, {
      releaseDeviceHoldsQueue: [gateA, gateB],
    });
    const seams = makeSeams(events, {
      store: store,
      engine: engine,
      distinctStores: true,
    });
    const sync = createUserDataSync({
      services: makeServices({ accountHolder: holder }),
      factory,
      seams: seams.seams,
    });
    // A starts; its sweep parks at gateA.
    sync.start('app-start');
    return tick().then(() => {
      // Logout during A's sweep: unpushed (pending store), generation bumps.
      return sync.handleLogout().then((outcome) => {
        expect(outcome).toEqual({ state: 'unpushed', exportAvailable: false });
        // B signs in and starts: its sweep parks at gateB and now owns the
        // shared pendingStore.
        holder.accountId = 'acc-2';
        sync.start('account-login');
        return tick();
      }).then(() => {
        expect(store.calls.releaseDeviceHoldsCount).toBe(2);
        // A's stale sweep resolves: its continuation must drop A's store
        // WITHOUT clearing B's pendingStore.
        gateA.resolve(1);
        return tick();
      }).then(() => {
        // Logout during B's sweep: still 'unpushed' (B's data pending).
        console.log('DEBUG events:', JSON.stringify(events));
        console.log('DEBUG relCount:', store.calls.releaseDeviceHoldsCount);
        return sync.handleLogout().then((outcome) => {
          console.log('DEBUG outcome:', JSON.stringify(outcome));
          expect(outcome).toEqual({ state: 'unpushed', exportAvailable: false });
          // Clean up: resolve B's sweep.
          gateB.resolve(1);
          return tick();
        });
      });
    });
  });

  it('happy path: gate passes, store opens, engine starts and runs one sync', () => {
    const events: string[] = [];
    const engine = makeEngineSeam(events);
    const seams = makeSeams(events, {
      store: makeStoreSeam(events),
      engine: engine,
    });
    const sync = createUserDataSync({
      services: makeServices(),
      factory,
      seams: seams.seams,
    });
    sync.start('app-start');
    return tick().then(() => {
      expect(seams.openStoreCalls).toEqual([
        { accountId: 'acc-1', factory: factory },
      ]);
      expect(seams.createEngineCalls).toEqual([
        { deviceId: 'dev-1', clientVersion: '0.1.0' },
      ]);
      // Engine started exactly once; the initial sync carries the reason.
      expect(engine.calls.startCount).toBe(1);
      expect(engine.calls.syncReasons).toContain('app-start');
      expect(sync.getSyncError()).toBe(null);
    });
  });

  it('idempotent start: two starts for the same account open the store once', () => {
    const events: string[] = [];
    const seams = makeSeams(events, {
      store: makeStoreSeam(events),
      engine: makeEngineSeam(events),
    });
    const sync = createUserDataSync({
      services: makeServices(),
      factory,
      seams: seams.seams,
    });
    sync.start('app-start');
    // Second call lands while the first is in flight: coalesced no-op (R3).
    sync.start('account-login');
    return tick().then(() => {
      expect(seams.openStoreCalls).toHaveLength(1);
      expect(seams.createEngineCalls).toHaveLength(1);
    });
  });

  it('handleLogout with an empty outbox drains, closes and deletes the database', () => {
    const events: string[] = [];
    const store = makeStoreSeam(events);
    const engine = makeEngineSeam(events);
    const seams = makeSeams(events, { store: store, engine: engine });
    const sync = createUserDataSync({
      services: makeServices(),
      factory,
      seams: seams.seams,
    });
    sync.start('app-start');
    return tick()
      .then(() => sync.handleLogout())
      .then((outcome) => {
        expect(outcome).toEqual({ state: 'cleared' });
        expect(seams.deleteCalls).toEqual(['omp-userdata-acc-1']);
        expect(sync.getSyncError()).toBe(null);
        // Full drain brief, step by step: stop -> awaitIdle ->
        // syncOnce('manual') -> countOutbox -> close -> delete.
        expect(engine.calls.stopCount).toBe(1);
        expect(engine.calls.awaitIdleCount).toBe(1);
        expect(engine.calls.syncReasons).toContain('manual');
        expect(store.calls.countOutboxCount).toBe(1);
        expect(store.calls.closeCount).toBe(1);
        // Ordering pinned: skipping awaitIdle or syncOnce('manual') fails.
        expect(events).toEqual([
          'store:init',
          'store:releaseDeviceHolds',
          'engine:create',
          'engine:start',
          'engine:syncOnce:app-start',
          'engine:stop',
          'engine:awaitIdle',
          'engine:syncOnce:manual',
          'store:countOutbox',
          'store:close',
          'deleteDb:omp-userdata-acc-1',
        ]);
      });
  });

  it('handleLogout with unpushed ops keeps the database and exports a backup', () => {
    const events: string[] = [];
    const store = makeStoreSeam(events, { countOutboxResult: 3 });
    const seams = makeSeams(events, {
      store: store,
      engine: makeEngineSeam(events),
    });
    const sync = createUserDataSync({
      services: makeServices(),
      factory,
      seams: seams.seams,
    });
    sync.start('app-start');
    return tick()
      .then(() => sync.handleLogout())
      .then((outcome) => {
        expect(outcome).toEqual({ state: 'unpushed', count: 3 });
        // close/delete NOT called: the database is kept for backup export.
        expect(seams.deleteCalls).toHaveLength(0);
        expect(store.calls.closeCount).toBe(0);
        return sync.exportBackup();
      })
      .then((json) => {
        expect(typeof json).toBe('string');
        const parsed = JSON.parse(json) as ExportBundle;
        expect(parsed.format).toBe('omp-userdata-export');
        expect(store.calls.exportAllCount).toBe(1);
      });
  });

  it('handleLogout without start is a cleared no-op', () => {
    const events: string[] = [];
    const seams = makeSeams(events, {
      store: makeStoreSeam(events),
      engine: makeEngineSeam(events),
    });
    const sync = createUserDataSync({
      services: makeServices(),
      factory,
      seams: seams.seams,
    });
    return sync.handleLogout().then((outcome) => {
      expect(outcome).toEqual({ state: 'cleared' });
      expect(seams.openStoreCalls).toHaveLength(0);
      expect(seams.deleteCalls).toHaveLength(0);
    });
  });

  it('countOutbox failure yields conservative unpushed without a count, and re-login restores sync', () => {
    const events: string[] = [];
    const engine = makeEngineSeam(events);
    const seams = makeSeams(events, {
      store: makeStoreSeam(events, {
        countOutboxError: new Error('idb read failed'),
      }),
      engine: engine,
    });
    const sync = createUserDataSync({
      services: makeServices(),
      factory,
      seams: seams.seams,
    });
    sync.start('app-start');
    return tick()
      .then(() => sync.handleLogout())
      .then((outcome) => {
        expect(outcome.state).toBe('unpushed');
        expect('count' in outcome).toBe(false);
        expect(sync.getSyncError()).not.toBe(null);
        // Greptile PR #69 (Fix B): the drain failure must not strand the
        // engine — a same-account re-login restarts sync (the engine state
        // is reset, so the already-started check no longer early-returns).
        sync.start('account-login');
        return tick();
      })
      .then(() => {
        expect(seams.openStoreCalls).toHaveLength(2);
        expect(engine.calls.startCount).toBeGreaterThanOrEqual(1);
        expect(engine.calls.syncReasons).toContain('account-login');
      });
  });

  it('a blocked delete yields conservative unpushed without reopening the store', () => {
    const events: string[] = [];
    const store = makeStoreSeam(events);
    const seams = makeSeams(events, {
      store: store,
      engine: makeEngineSeam(events),
      deleteError: new Error('delete blocked'),
    });
    const sync = createUserDataSync({
      services: makeServices(),
      factory,
      seams: seams.seams,
    });
    sync.start('app-start');
    return tick()
      .then(() => sync.handleLogout())
      .then((outcome) => {
        // Greptile PR #69 (Fix L): a blocked delete is QUEUED per the
        // IndexedDB spec (not cancelled) and completes once the blocking
        // connections close. A same-name open issued now would wait behind
        // the delete and then see a wiped database, so do NOT reopen: the
        // outcome is conservative 'unpushed' without a count, the error is
        // recorded, and the store is released. exportAvailable=false tells
        // Settings not to offer the export button (Greptile round 5).
        expect(outcome).toEqual({ state: 'unpushed', exportAvailable: false });
        expect(sync.getSyncError()).not.toBe(null);
        expect(seams.deleteCalls).toEqual(['omp-userdata-acc-1']);
        expect(seams.openStoreCalls).toHaveLength(1); // init only, no reopen
        // No store is retained: exportBackup rejects without touching it.
        return sync.exportBackup().then(
          () => {
            throw new Error('expected exportBackup to reject');
          },
          () => {
            expect(store.calls.exportAllCount).toBe(0);
          },
        );
      });
  });

  it('logout during the registration-gate wait invalidates the pending start', () => {
    const events: string[] = [];
    const gate = deferred();
    const engine = makeEngineSeam(events);
    const seams = makeSeams(events, {
      store: makeStoreSeam(events),
      engine: engine,
    });
    const sync = createUserDataSync({
      services: makeServices({ registration: gate.promise }),
      factory,
      seams: seams.seams,
    });
    sync.start('app-start'); // chain parks at the gate
    // Logout lands while the chain waits: fast path (no engine yet) ->
    // cleared; then the gate resolves and the stale chain must abort at
    // its generation checkpoint (Greptile PR #69 finding).
    return sync.handleLogout().then((outcome) => {
      expect(outcome).toEqual({ state: 'cleared' });
      gate.resolve();
      return tick();
    }).then(() => {
      expect(seams.openStoreCalls).toHaveLength(0);
      expect(engine.calls.startCount).toBe(0);
      expect(sync.getSyncError()).toBe(null);
    });
  });

  it('account switch during the gate wait is not dropped and pairs with the new account', () => {
    const events: string[] = [];
    const gate = deferred();
    const holder = { accountId: 'A' };
    const engine = makeEngineSeam(events);
    const seams = makeSeams(events, {
      store: makeStoreSeam(events),
      engine: engine,
    });
    const sync = createUserDataSync({
      services: makeServices({
        registration: gate.promise,
        accountHolder: holder,
      }),
      factory,
      seams: seams.seams,
    });
    sync.start('app-start'); // chain A in flight at the gate
    holder.accountId = 'B';
    sync.start('account-login'); // switch: NOT dropped (generation bump)
    gate.resolve();
    return tick().then(() => {
      // Only B's store opens; no engine for A; the sync carries the new
      // login reason (Greptile PR #69 finding).
      expect(seams.openStoreCalls.map((call) => call.accountId)).toEqual(['B']);
      expect(engine.calls.startCount).toBe(1);
      expect(engine.calls.syncReasons).toContain('account-login');
      expect(sync.getSyncError()).toBe(null);
    });
  });

  it('logout during openStore drops the opened store without assigning it', () => {
    const events: string[] = [];
    const openGate = deferred();
    const store = makeStoreSeam(events);
    const engine = makeEngineSeam(events);
    const seams = makeSeams(events, {
      store: store,
      engine: engine,
      openStoreGate: openGate.promise,
    });
    const sync = createUserDataSync({
      services: makeServices(),
      factory,
      seams: seams.seams,
    });
    sync.start('app-start');
    return tick() // chain reaches openStore and parks at the gate
      .then(() => sync.handleLogout())
      .then((outcome) => {
        expect(outcome).toEqual({ state: 'cleared' }); // fast path: no engine yet
        openGate.resolve();
        return tick();
      })
      .then(() => {
        // Superseded mid-open: the opened store is closed, NOT assigned;
        // no engine is created/started (Greptile PR #69 finding).
        expect(store.calls.closeCount).toBeGreaterThanOrEqual(1);
        expect(engine.calls.startCount).toBe(0);
        expect(events.indexOf('engine:create')).toBe(-1);
        expect(sync.getSyncError()).toBe(null);
      });
  });

  it('logout during openStore then account switch drops A and never starts its engine', () => {
    const events: string[] = [];
    const openGate = deferred();
    const holder = { accountId: 'A' };
    const store = makeStoreSeam(events);
    const engine = makeEngineSeam(events);
    const seams = makeSeams(events, {
      store: store,
      engine: engine,
      openStoreGate: openGate.promise,
    });
    const sync = createUserDataSync({
      services: makeServices({ accountHolder: holder }),
      factory,
      seams: seams.seams,
    });
    sync.start('app-start');
    return tick() // chain A reaches openStore and parks at the gate
      .then(() => sync.handleLogout())
      .then((outcome) => {
        expect(outcome).toEqual({ state: 'cleared' }); // fast path: no engine yet
        // Account B logs in while A's openStore() is still pending: the
        // resolved open must not publish A's store/engine for B's session
        // (CodeRabbit PR #69).
        holder.accountId = 'B';
        openGate.resolve();
        return tick();
      })
      .then(() => {
        expect(seams.openStoreCalls.map((call) => call.accountId)).toEqual(['A']);
        expect(store.calls.closeCount).toBeGreaterThanOrEqual(1);
        expect(events.indexOf('engine:create')).toBe(-1);
        expect(engine.calls.startCount).toBe(0);
        expect(sync.getSyncError()).toBe(null);
        // B then starts cleanly for its own account.
        sync.start('account-login');
        return tick();
      })
      .then(() => {
        expect(seams.openStoreCalls.map((call) => call.accountId)).toEqual([
          'A',
          'B',
        ]);
        expect(engine.calls.startCount).toBe(1);
        expect(engine.calls.syncReasons).not.toContain('app-start');
        expect(engine.calls.syncReasons).toContain('account-login');
      });
  });

  it('resolveClientVersion strips v and validates bare semver', () => {
    expect(resolveClientVersion('v0.1.0')).toBe('0.1.0');
    expect(resolveClientVersion('0.1.0')).toBe('0.1.0');
    expect(resolveClientVersion('garbage')).toBe(undefined);
    expect(resolveClientVersion('')).toBe(undefined);
  });

  it('an absent IndexedDB factory records a sync error and never opens a store', () => {
    const events: string[] = [];
    const seams = makeSeams(events, {
      store: makeStoreSeam(events),
      engine: makeEngineSeam(events),
    });
    const sync = createUserDataSync({
      services: makeServices(),
      seams: seams.seams,
    });
    expect(() => sync.start('app-start')).not.toThrow();
    return tick().then(() => {
      expect(seams.openStoreCalls).toHaveLength(0);
      expect(sync.getSyncError()).not.toBe(null);
    });
  });

  it('start after an unpushed logout reopens the store and closes the leftover first', () => {
    const events: string[] = [];
    const store = makeStoreSeam(events, { countOutboxResult: 3 });
    const seams = makeSeams(events, {
      store: store,
      engine: makeEngineSeam(events),
    });
    const sync = createUserDataSync({
      services: makeServices(),
      factory,
      seams: seams.seams,
    });
    sync.start('app-start');
    return tick()
      .then(() => sync.handleLogout())
      .then(() => {
        sync.start('account-login');
      })
      .then(() => tick())
      .then(() => {
        expect(seams.openStoreCalls).toHaveLength(2);
        // The leftover store from the unpushed logout is closed BEFORE the
        // second open (design §6.1 step 4) — ordering, not just a count.
        expect(store.calls.closeCount).toBe(1);
        const closeIdx = events.indexOf('store:close');
        expect(closeIdx).toBeGreaterThanOrEqual(0);
        expect(closeIdx).toBeLessThan(events.lastIndexOf('store:init'));
      });
  });

  // CodeRabbit PR #69 (Fix I): after an unpushed logout the store is
  // retained (engine state reset). A SECOND logout (user left Settings and
  // returned) enters the no-engine branch and must NOT close the retained
  // store or report it cleared — the DB still holds unpushed data.
  it('a second logout after an unpushed one keeps the retained store unpushed', () => {
    const events: string[] = [];
    const store = makeStoreSeam(events, { countOutboxResult: 1 });
    const seams = makeSeams(events, {
      store: store,
      engine: makeEngineSeam(events),
    });
    const sync = createUserDataSync({
      services: makeServices(),
      factory,
      seams: seams.seams,
    });
    sync.start('app-start');
    return tick()
      .then(() => sync.handleLogout())
      .then((outcome) => {
        // First logout: unpushed remainder keeps store + database.
        expect(outcome).toEqual({ state: 'unpushed', count: 1 });
        expect(store.calls.closeCount).toBe(0);
        return sync.handleLogout();
      })
      .then((outcome) => {
        // Second logout: conservative unpushed, NO store close, no delete.
        expect(outcome.state).toBe('unpushed');
        expect('count' in outcome).toBe(false);
        expect(store.calls.closeCount).toBe(0);
        expect(seams.deleteCalls).toHaveLength(0);
        // The retained store is still usable for the backup export.
        return sync.exportBackup();
      })
      .then((json) => {
        expect(typeof json).toBe('string');
        expect(store.calls.exportAllCount).toBe(1);
      });
  });
});
