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
}

interface StoreSeamOptions {
  countOutboxResult?: number;
  countOutboxError?: Error;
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
}

function makeServices(options?: ServicesOptions): BackendServices {
  const accountId =
    options !== undefined && options.accountId !== undefined
      ? options.accountId
      : 'acc-1';
  const registrationError =
    options !== undefined ? options.registrationError : undefined;
  const services = {
    session: {
      get(): { token: string; accountId: string } | null {
        return { token: 't', accountId: accountId };
      },
    },
    transport: {},
    deviceId: {
      get(): string {
        return 'dev-1';
      },
    },
    waitForLoginRegistration(): Promise<void> {
      return Promise.resolve();
    },
    getRegistrationError(): Error | null {
      return registrationError !== undefined ? registrationError : null;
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
      return options.store.seam.init(accountId).then(() => options.store.seam);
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

  it('countOutbox failure yields conservative unpushed without a count', () => {
    const events: string[] = [];
    const seams = makeSeams(events, {
      store: makeStoreSeam(events, {
        countOutboxError: new Error('idb read failed'),
      }),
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
        expect(outcome.state).toBe('unpushed');
        expect('count' in outcome).toBe(false);
        expect(sync.getSyncError()).not.toBe(null);
      });
  });

  it('a blocked delete still clears the logout and records the error', () => {
    const events: string[] = [];
    const seams = makeSeams(events, {
      store: makeStoreSeam(events),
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
        expect(outcome).toEqual({ state: 'cleared' });
        expect(sync.getSyncError()).not.toBe(null);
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
});
