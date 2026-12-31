/// <reference types="node" />
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import type { SecretStore } from '@omp/torrserver';
import {
  DeviceRegistrationError,
  SqliteStorageBackend,
  SyncEngine,
  UserDataStore,
  createUuid4,
  createUuid7,
} from '@omp/userdata';
import type { SqliteConnection, SqliteValue } from '@omp/userdata';
import type {
  RegisterDeviceRequest,
  RegisterDeviceResponse,
  SqliteDriver,
  SyncTriggerReason,
} from '@omp/userdata';
import {
  BACKEND_BASE_URL_KEY,
  SESSION_RESET_KEY,
  SESSION_SECRET_REF,
  createBackendAuth,
  type BackendAuth,
  type Session,
  type StorageLike,
} from '../backendAuth';
import { DEVICE_ID_SECRET_REF } from './deviceId';

/** Minimal real SQLite driver over node:sqlite for the SyncEngine tests. */
function createNodeSqliteDriver(): SqliteDriver {
  const databases = new Map<string, DatabaseSync>();
  return {
    async open(name: string): Promise<SqliteConnection> {
      const db = new DatabaseSync(':memory:');
      databases.set(name, db);
      return {
        async execute(sql: string, params?: readonly SqliteValue[]): Promise<void> {
          if (params === undefined) {
            db.exec(sql);
          } else {
            db.prepare(sql).run(...params);
          }
        },
        async query<T extends Record<string, unknown>>(
          sql: string,
          params?: readonly SqliteValue[],
        ): Promise<T[]> {
          const statement = db.prepare(sql);
          const rows =
            params === undefined ? statement.all() : statement.all(...params);
          return rows as T[];
        },
        close(): void {
          db.close();
        },
      };
    },
    async deleteDatabase(name: string): Promise<void> {
      const db = databases.get(name);
      if (db !== undefined) {
        db.close();
        databases.delete(name);
      }
    },
  };
}
import {
  recoverAfterFailedLogout,
  shouldRestartAccountUserData,
} from './logoutRecovery';
import { createSessionBoundTransport } from './sessionTransport';
import {
  LOCAL_ACCOUNT_ID,
  createMobileUserData,
  type CreateMobileUserDataOptions,
  type EngineOptsSeam,
  type EngineSeam,
  type MobileUserDataSeams,
  type StoreSeam,
  type SyncResultLike,
  type TransportSeam,
} from './userData';

function createMemorySecrets(): SecretStore & {
  dump(): Map<string, string>;
} {
  const map = new Map<string, string>();
  return {
    put: async (ref, secret) => {
      map.set(ref, secret);
    },
    get: async (ref) => map.get(ref),
    delete: async (ref) => {
      map.delete(ref);
    },
    dump: () => map,
  };
}

function deterministicRandomSource(): (dest: Uint8Array) => void {
  let counter = 0;
  return (dest: Uint8Array) => {
    counter += 1;
    for (let i = 0; i < dest.length; i += 1) {
      dest[i] = (counter * 41 + i * 17) & 0xff;
    }
  };
}

function createFakeAuth(
  initial: Session | null = null,
  options: { init?: () => Promise<void>; baseUrl?: string } = {},
) {
  let session = initial;
  let baseUrl = options.baseUrl ?? 'https://backend.example.com';
  const auth: BackendAuth = {
    getBaseUrl: () => baseUrl,
    setBaseUrl: async (url: string) => {
      baseUrl = url;
    },
    requestEmailCode: async () => undefined,
    verifyEmailCode: async () => {
      throw new Error('unused');
    },
    init: () => (options.init ? options.init() : Promise.resolve()),
    getSession: () => session,
    logout: async () => {
      session = null;
    },
  };
  return {
    auth,
    setSession(next: Session | null) {
      session = next;
    },
    setBaseUrl(url: string) {
      baseUrl = url;
    },
  };
}

function createFakeTransport(options: {
  register?: (req: RegisterDeviceRequest) => Promise<RegisterDeviceResponse>;
} = {}) {
  const registerCalls: RegisterDeviceRequest[] = [];
  const transport: TransportSeam = {
    push: async () => ({ results: [], cursor: 0 }),
    pull: async () => ({ changes: [], nextCursor: 0, hasMore: false }),
    bootstrap: async () => ({ snapshot: {}, cursor: 0 }),
    registerDevice: async (req) => {
      registerCalls.push(req);
      if (options.register) return options.register(req);
      return { status: 'registered', deviceId: req.deviceId };
    },
  };
  return { transport, registerCalls };
}

interface FakeStore extends StoreSeam {
  closed: boolean;
  ensureDeviceIdCalls: number;
  releaseDeviceHoldsCalls: number;
  initCalls: string[];
}

interface FakeEngine extends EngineSeam {
  store: StoreSeam;
  api: TransportSeam;
  opts: EngineOptsSeam;
  started: boolean;
  stopped: boolean;
  awaited: number;
  syncReasons: Array<SyncTriggerReason | undefined>;
}

function createFakeSeams(
  options: {
    onSync?: (
      api: TransportSeam,
      reason: SyncTriggerReason | undefined,
    ) => Promise<SyncResultLike>;
  } = {},
) {
  const openedStores: string[] = [];
  const stores = new Map<string, FakeStore>();
  const engines: FakeEngine[] = [];
  const deleted: string[] = [];
  let countOutbox = 0;
  let deleteError: Error | undefined;
  let syncResult: SyncResultLike = { ok: true, error: null };
  let openStoreFailures = 0;
  let openStoreOverride: ((accountId: string) => Promise<void>) | undefined;

  const seams: MobileUserDataSeams = {
    openStore: async (accountId) => {
      openedStores.push(accountId);
      if (openStoreOverride !== undefined) await openStoreOverride(accountId);
      if (openStoreFailures > 0) {
        openStoreFailures -= 1;
        throw new Error('open store failed');
      }
      const store: FakeStore = {
        closed: false,
        ensureDeviceIdCalls: 0,
        releaseDeviceHoldsCalls: 0,
        initCalls: [],
        async init(id) {
          store.initCalls.push(id);
        },
        close() {
          store.closed = true;
        },
        async countOutbox() {
          return countOutbox;
        },
        async releaseDeviceHolds() {
          store.releaseDeviceHoldsCalls += 1;
          return 0;
        },
        async ensureDeviceId() {
          store.ensureDeviceIdCalls += 1;
          return 'device-id-from-meta';
        },
      };
      stores.set(accountId, store);
      return store;
    },
    createEngine(store, api, opts) {
      const engine: FakeEngine = {
        store,
        api,
        opts,
        started: false,
        stopped: false,
        awaited: 0,
        syncReasons: [],
        start() {
          engine.started = true;
        },
        stop() {
          engine.stopped = true;
        },
        async syncOnce(reason) {
          engine.syncReasons.push(reason);
          if (options.onSync !== undefined) return options.onSync(api, reason);
          return { ...syncResult };
        },
        async awaitIdle() {
          engine.awaited += 1;
        },
      };
      engines.push(engine);
      return engine;
    },
    deleteDatabase: async (accountId) => {
      if (deleteError) throw deleteError;
      deleted.push(accountId);
    },
  };

  return {
    seams,
    openedStores,
    stores,
    engines,
    deleted,
    setCountOutbox(value: number) {
      countOutbox = value;
    },
    setDeleteError(error: Error | undefined) {
      deleteError = error;
    },
    setSyncResult(result: SyncResultLike) {
      syncResult = result;
    },
    setOpenStoreFailures(count: number) {
      openStoreFailures = count;
    },
    setOpenStoreOverride(fn: ((accountId: string) => Promise<void>) | undefined) {
      openStoreOverride = fn;
    },
  };
}

function createService(
  auth: BackendAuth,
  transport: TransportSeam,
  seams: MobileUserDataSeams,
  extra: {
    deviceName?: string;
    randomSource?: (dest: Uint8Array) => void;
    startRetryBaseMs?: number;
    startRetryMaxMs?: number;
    createTransport?: CreateMobileUserDataOptions['createTransport'];
  } = {},
) {
  const secrets = createMemorySecrets();
  const service = createMobileUserData({
    auth,
    transport,
    ...(extra.createTransport !== undefined
      ? { createTransport: extra.createTransport }
      : {}),
    driver: {} as SqliteDriver,
    secrets,
    randomSource: extra.randomSource ?? deterministicRandomSource(),
    platform: 'android',
    ...(extra.deviceName !== undefined ? { deviceName: extra.deviceName } : {}),
    ...(extra.startRetryBaseMs !== undefined
      ? { startRetryBaseMs: extra.startRetryBaseMs }
      : {}),
    ...(extra.startRetryMaxMs !== undefined
      ? { startRetryMaxMs: extra.startRetryMaxMs }
      : {}),
    clientVersion: '1.2.3',
    seams,
  });
  return { service, secrets };
}

const SESSION_A: Session = { token: 'tok-a', accountId: 'acc-a' };
const SESSION_B: Session = { token: 'tok-b', accountId: 'acc-b' };

describe('createMobileUserData', () => {
  it('uses omp-userdata-local without network when there is no session', async () => {
    const { auth } = createFakeAuth(null);
    const { transport, registerCalls } = createFakeTransport();
    const seams = createFakeSeams();
    const { service } = createService(auth, transport, seams.seams);

    service.start('app-start');
    await service.flush();

    expect(seams.openedStores).toEqual([LOCAL_ACCOUNT_ID]);
    expect(seams.engines).toHaveLength(0);
    expect(registerCalls).toHaveLength(0);
    expect(seams.stores.get(LOCAL_ACCOUNT_ID)?.ensureDeviceIdCalls).toBe(1);
    expect(seams.stores.get(LOCAL_ACCOUNT_ID)?.releaseDeviceHoldsCalls).toBe(0);

    service.start('manual');
    await service.flush();
    expect(seams.openedStores).toEqual([LOCAL_ACCOUNT_ID]); // already open
    expect(service.getSyncError()).toBeNull();
  });

  it('opens the account container after device registration and starts SyncEngine', async () => {
    const { auth } = createFakeAuth(SESSION_A);
    const { transport, registerCalls } = createFakeTransport();
    const seams = createFakeSeams();
    const { service, secrets } = createService(auth, transport, seams.seams, {
      deviceName: 'Pixel 9',
    });

    service.start('app-start');
    await service.flush();

    const deviceId = secrets.dump().get(DEVICE_ID_SECRET_REF);
    expect(deviceId).toMatch(/^[0-9a-f-]+$/);
    expect(registerCalls).toEqual([
      { deviceId, name: 'Pixel 9', platform: 'android' },
    ]);
    expect(seams.openedStores).toEqual(['acc-a']);
    const store = seams.stores.get('acc-a');
    expect(store?.releaseDeviceHoldsCalls).toBe(1);
    expect(seams.engines).toHaveLength(1);
    const engine = seams.engines[0];
    expect(engine?.opts).toMatchObject({ deviceId, clientVersion: '1.2.3' });
    expect(typeof engine?.opts.onResult).toBe('function');
    expect(engine?.started).toBe(true);
    expect(engine?.syncReasons).toEqual(['app-start']);
    expect(service.getSyncError()).toBeNull();
  });

  it('falls back to "OMP <platform>" when no device name is given', async () => {
    const { auth } = createFakeAuth(SESSION_A);
    const { transport, registerCalls } = createFakeTransport();
    const seams = createFakeSeams();
    const { service } = createService(auth, transport, seams.seams);

    service.start('app-start');
    await service.flush();
    expect(registerCalls[0]?.name).toBe('OMP android');
  });

  it('reuses the running engine on repeated start for the same account', async () => {
    const { auth } = createFakeAuth(SESSION_A);
    const { transport, registerCalls } = createFakeTransport();
    const seams = createFakeSeams();
    const { service } = createService(auth, transport, seams.seams);

    service.start('app-start');
    await service.flush();
    service.start('manual');
    await service.flush();

    expect(seams.openedStores).toEqual(['acc-a']);
    expect(registerCalls).toHaveLength(1);
    expect(seams.engines).toHaveLength(1);
    expect(seams.engines[0]?.syncReasons).toEqual(['app-start', 'manual']);
  });

  it('closes the pre-opened store and does not start sync when device registration fails', async () => {
    const { auth } = createFakeAuth(SESSION_A);
    let fail = true;
    const { transport, registerCalls } = createFakeTransport({
      register: async (req) => {
        if (fail) throw new Error('device_account_conflict');
        return { status: 'registered', deviceId: req.deviceId };
      },
    });
    const seams = createFakeSeams();
    const { service } = createService(auth, transport, seams.seams);

    service.start('app-start');
    await service.flush();

    expect(registerCalls).toHaveLength(1);
    expect(seams.openedStores).toEqual(['acc-a']);
    expect(seams.stores.get('acc-a')?.closed).toBe(true);
    expect(seams.engines).toHaveLength(0);
    expect(service.getSyncError()).not.toBeNull();

    fail = false;
    service.start('account-login');
    await service.flush();
    expect(registerCalls).toHaveLength(2);
    expect(seams.openedStores).toEqual(['acc-a', 'acc-a']);
    expect(seams.engines).toHaveLength(1);
    expect(seams.engines[0]?.syncReasons).toEqual(['account-login']);
    expect(service.getSyncError()).toBeNull();
  });

  it('retries failed startup with backoff and opens the account after recovery', async () => {
    vi.useFakeTimers();
    try {
      const { auth } = createFakeAuth(SESSION_A);
      let fail = true;
      const { transport, registerCalls } = createFakeTransport({
        register: async (req) => {
          if (fail) throw new Error('network down');
          return { status: 'registered', deviceId: req.deviceId };
        },
      });
      const seams = createFakeSeams();
      const { service } = createService(auth, transport, seams.seams, {
        startRetryBaseMs: 100,
        startRetryMaxMs: 200,
      });

      service.start('app-start');
      await service.flush();
      expect(registerCalls).toHaveLength(1);
      expect(seams.openedStores).toEqual(['acc-a']);
      expect(seams.stores.get('acc-a')?.closed).toBe(true);
      expect(seams.engines).toHaveLength(0);
      expect(service.getSyncError()).not.toBeNull();

      fail = false;
      await vi.advanceTimersByTimeAsync(100);
      await service.flush();

      expect(registerCalls).toHaveLength(2);
      expect(seams.openedStores).toEqual(['acc-a', 'acc-a']);
      expect(seams.engines).toHaveLength(1);
      expect(seams.engines[0]?.syncReasons).toEqual(['retry']);
      expect(service.getSyncError()).toBeNull();
      await service.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('records failed sync results in syncError and clears it after a successful round', async () => {
    const { auth } = createFakeAuth(SESSION_A);
    const { transport } = createFakeTransport();
    const seams = createFakeSeams();
    const { service } = createService(auth, transport, seams.seams);
    seams.setSyncResult({ ok: false, error: 'network down' });

    service.start('app-start');
    await service.flush();
    await Promise.resolve();
    await Promise.resolve();
    expect(service.getSyncError()).not.toBeNull();

    seams.setSyncResult({ ok: true, error: null });
    service.start('manual');
    await service.flush();
    await Promise.resolve();
    await Promise.resolve();
    expect(service.getSyncError()).toBeNull();
  });

  it('startLocal opens local mode without restoring credentials after logout', async () => {
    let initCalls = 0;
    const { auth } = createFakeAuth(SESSION_A, {
      init: async () => {
        initCalls += 1;
      },
    });
    const { transport } = createFakeTransport();
    const seams = createFakeSeams();
    const { service } = createService(auth, transport, seams.seams);

    service.start('app-start');
    await service.flush();
    expect(initCalls).toBe(1);
    await service.handleLogout();

    // Simulate auth.logout() failing to delete the stored credentials: the
    // session is still present in memory and in the SecretStore.
    service.startLocal('app-start');
    await service.flush();

    expect(initCalls).toBe(1);
    expect(seams.openedStores).toEqual(['acc-a', LOCAL_ACCOUNT_ID]);
    expect(seams.engines).toHaveLength(1);
    expect(seams.stores.get(LOCAL_ACCOUNT_ID)?.closed).toBe(false);
    expect(service.getSyncError()).toBeNull();
  });

  it('getLocalHistoryStore reuses the active local store and closes it on dispose', async () => {
    const { auth } = createFakeAuth(null);
    const { transport } = createFakeTransport();
    const seams = createFakeSeams();
    const { service } = createService(auth, transport, seams.seams);

    service.start('app-start');
    await service.flush();
    const store = await service.getLocalHistoryStore();

    expect(seams.openedStores).toEqual([LOCAL_ACCOUNT_ID]);
    expect(store).toBe(seams.stores.get(LOCAL_ACCOUNT_ID));
    await service.dispose();
    expect(seams.stores.get(LOCAL_ACCOUNT_ID)?.closed).toBe(true);
  });

  it('getLocalHistoryStore opens the local container alongside an account and keeps it on logout', async () => {
    const { auth } = createFakeAuth(SESSION_A);
    const { transport } = createFakeTransport();
    const seams = createFakeSeams();
    const { service } = createService(auth, transport, seams.seams);

    service.start('app-start');
    await service.flush();
    const first = await service.getLocalHistoryStore();
    const second = await service.getLocalHistoryStore();
    expect(first).toBe(second);
    expect(first).toBe(seams.stores.get(LOCAL_ACCOUNT_ID));
    expect(seams.openedStores).toEqual(['acc-a', LOCAL_ACCOUNT_ID]);
    expect(seams.stores.get('acc-a')?.closed).toBe(false);

    await service.handleLogout();
    expect(seams.stores.get('acc-a')?.closed).toBe(true);
    expect(seams.stores.get(LOCAL_ACCOUNT_ID)?.closed).toBe(false);
    await service.dispose();
    expect(seams.stores.get(LOCAL_ACCOUNT_ID)?.closed).toBe(true);
  });

  it('shares one account store open between startup and history initialization', async () => {
    const { auth } = createFakeAuth(SESSION_A);
    const { transport } = createFakeTransport();
    const seams = createFakeSeams();
    let releaseOpen: (() => void) | undefined;
    const openGate = new Promise<void>((resolve) => {
      releaseOpen = resolve;
    });
    seams.setOpenStoreOverride(async (accountId) => {
      if (accountId === 'acc-a') await openGate;
    });
    const { service } = createService(auth, transport, seams.seams);

    service.start('app-start');
    const historyStore = service.getLocalHistoryStore();
    releaseOpen?.();
    await Promise.all([historyStore, service.flush()]);

    expect(seams.openedStores.filter((id) => id === 'acc-a')).toHaveLength(1);
    expect(seams.stores.get('acc-a')?.closed).toBe(false);
    await service.dispose();
    expect(seams.stores.get('acc-a')?.closed).toBe(true);
  });

  it('closes superseded account opens started by getLocalHistoryStore', async () => {
    const { auth } = createFakeAuth(SESSION_A);
    const { transport } = createFakeTransport();
    const seams = createFakeSeams();
    let releaseOpen: (() => void) | undefined;
    const openGate = new Promise<void>((resolve) => {
      releaseOpen = resolve;
    });
    seams.setOpenStoreOverride(async (accountId) => {
      if (accountId === 'acc-a') await openGate;
    });
    const { service } = createService(auth, transport, seams.seams);

    const pendingStore = service.getLocalHistoryStore();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await service.handleLogout();
    releaseOpen?.();
    const store = await pendingStore;

    expect(seams.stores.get('acc-a')?.closed).toBe(true);
    expect(seams.openedStores.filter((id) => id === 'acc-a')).toHaveLength(1);
    expect(store).toBe(seams.stores.get(LOCAL_ACCOUNT_ID));
    await service.dispose();
  });

  it('records an error and stays stopped when the session has no accountId', async () => {
    const { auth } = createFakeAuth({ token: 'tok' });
    const { transport, registerCalls } = createFakeTransport();
    const seams = createFakeSeams();
    const { service } = createService(auth, transport, seams.seams);

    service.start('app-start');
    await service.flush();

    expect(seams.openedStores).toEqual([]);
    expect(seams.engines).toHaveLength(0);
    expect(registerCalls).toHaveLength(0);
    expect(service.getSyncError()).not.toBeNull();
  });

  it('is fail-closed when the CSPRNG source throws', async () => {
    const { auth } = createFakeAuth(SESSION_A);
    const { transport, registerCalls } = createFakeTransport();
    const seams = createFakeSeams();
    const { service } = createService(auth, transport, seams.seams, {
      randomSource: () => {
        throw new Error('no csprng');
      },
    });

    service.start('app-start');
    await service.flush();

    expect(registerCalls).toHaveLength(0);
    expect(seams.openedStores).toEqual([]);
    expect(service.getSyncError()).not.toBeNull();
  });

  it('logout drains, deletes the empty account DB and never touches local', async () => {
    const { auth } = createFakeAuth(SESSION_A);
    const { transport } = createFakeTransport();
    const seams = createFakeSeams();
    const { service } = createService(auth, transport, seams.seams);

    service.start('app-start');
    await service.flush();
    seams.setCountOutbox(0);

    const outcome = await service.handleLogout();

    expect(outcome).toEqual({ state: 'cleared' });
    const engine = seams.engines[0];
    expect(engine?.stopped).toBe(true);
    expect(engine?.awaited).toBe(1);
    expect(engine?.syncReasons).toEqual(['app-start', 'manual']);
    expect(seams.stores.get('acc-a')?.closed).toBe(true);
    expect(seams.deleted).toEqual(['acc-a']);
  });

  it('keeps the account DB and reports the count when ops are unpushed', async () => {
    const { auth } = createFakeAuth(SESSION_A);
    const { transport } = createFakeTransport();
    const seams = createFakeSeams();
    const { service } = createService(auth, transport, seams.seams);

    service.start('app-start');
    await service.flush();
    seams.setCountOutbox(2);

    const outcome = await service.handleLogout();

    expect(outcome).toEqual({ state: 'unpushed', count: 2 });
    expect(seams.stores.get('acc-a')?.closed).toBe(true);
    expect(seams.deleted).toEqual([]);
  });

  it('logout of the local container never deletes or closes it', async () => {
    const { auth } = createFakeAuth(null);
    const { transport } = createFakeTransport();
    const seams = createFakeSeams();
    const { service } = createService(auth, transport, seams.seams);

    service.start('app-start');
    await service.flush();
    const outcome = await service.handleLogout();

    expect(outcome).toEqual({ state: 'cleared' });
    expect(seams.deleted).toEqual([]);
    expect(seams.stores.get(LOCAL_ACCOUNT_ID)?.closed).toBe(false);
  });

  it('records a delete failure and returns unpushed', async () => {
    const { auth } = createFakeAuth(SESSION_A);
    const { transport } = createFakeTransport();
    const seams = createFakeSeams();
    const { service } = createService(auth, transport, seams.seams);

    service.start('app-start');
    await service.flush();
    seams.setDeleteError(new Error('delete blocked'));

    const outcome = await service.handleLogout();

    expect(outcome).toEqual({ state: 'unpushed' });
    expect(service.getSyncError()).not.toBeNull();
  });

  it('logout supersedes an in-flight start so the stale chain publishes nothing', async () => {
    let releaseInit: (() => void) | undefined;
    const initPromise = new Promise<void>((resolve) => {
      releaseInit = resolve;
    });
    const { auth } = createFakeAuth(SESSION_A, { init: () => initPromise });
    const { transport, registerCalls } = createFakeTransport();
    const seams = createFakeSeams();
    const { service } = createService(auth, transport, seams.seams);

    service.start('app-start');
    const logout = service.handleLogout();
    releaseInit?.();
    const outcome = await logout;
    await service.flush();

    expect(outcome).toEqual({ state: 'cleared' });
    expect(registerCalls).toHaveLength(0);
    expect(seams.openedStores).toEqual([]);
    expect(seams.engines).toHaveLength(0);
  });

  it('account switch opens the new account DB; logout deletes only the old account', async () => {
    const { auth, setSession } = createFakeAuth(SESSION_A);
    const { transport } = createFakeTransport();
    const seams = createFakeSeams();
    const { service } = createService(auth, transport, seams.seams);

    service.start('app-start');
    await service.flush();
    await service.handleLogout();
    setSession(SESSION_B);
    service.start('account-login');
    await service.flush();

    expect(seams.openedStores).toEqual(['acc-a', 'acc-b']);
    expect(seams.deleted).toEqual(['acc-a']);
    expect(seams.engines).toHaveLength(2);
    expect(seams.engines[1]?.syncReasons).toEqual(['account-login']);
  });

  it('dispose stops the engine and closes the store without deleting data', async () => {
    const { auth } = createFakeAuth(SESSION_A);
    const { transport } = createFakeTransport();
    const seams = createFakeSeams();
    const { service } = createService(auth, transport, seams.seams);

    service.start('app-start');
    await service.flush();
    await service.dispose();

    expect(seams.engines[0]?.stopped).toBe(true);
    expect(seams.stores.get('acc-a')?.closed).toBe(true);
    expect(seams.deleted).toEqual([]);

    service.start('manual');
    await service.flush();
    expect(seams.openedStores).toEqual(['acc-a']); // disposed: no restart
  });

  // CodeRabbit PR #106: device_account_conflict is permanent - no retry loop.
  it('does not retry a permanent device_account_conflict', async () => {
    vi.useFakeTimers();
    try {
      const { auth } = createFakeAuth(SESSION_A);
      const { transport, registerCalls } = createFakeTransport({
        register: async () => {
          throw new DeviceRegistrationError(
            'device_account_conflict',
            'uuid belongs to another account',
          );
        },
      });
      const seams = createFakeSeams();
      const { service } = createService(auth, transport, seams.seams, {
        startRetryBaseMs: 100,
        startRetryMaxMs: 200,
      });

      service.start('app-start');
      await service.flush();
      expect(registerCalls).toHaveLength(1);
      expect(service.getSyncError()).not.toBeNull();

      await vi.advanceTimersByTimeAsync(600_000);
      await service.flush();

      expect(registerCalls).toHaveLength(1);
      expect(seams.openedStores).toEqual(['acc-a']);
      expect(seams.stores.get('acc-a')?.closed).toBe(true);
      expect(seams.engines).toHaveLength(0);
      expect(service.getSyncError()).not.toBeNull();
      expect(service.hasDeviceAccountConflict()).toBe(true);
      await service.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  // Greptile PR #106: a conflict from an automatic retry must notify the UI.
  it('notifies conflict listeners when a retry hits device_account_conflict', async () => {
    vi.useFakeTimers();
    try {
      const { auth } = createFakeAuth(SESSION_A);
      let registerCalls = 0;
      const { transport } = createFakeTransport({
        register: async () => {
          registerCalls += 1;
          if (registerCalls === 1) throw new Error('network down');
          throw new DeviceRegistrationError(
            'device_account_conflict',
            'uuid belongs to another account',
          );
        },
      });
      const seams = createFakeSeams();
      const { service } = createService(auth, transport, seams.seams, {
        startRetryBaseMs: 100,
        startRetryMaxMs: 200,
      });
      const states: boolean[] = [];
      const unsubscribe = service.onDeviceAccountConflictChange((conflict) => {
        states.push(conflict);
      });

      service.start('app-start');
      await service.flush();
      expect(states).toEqual([]);

      await vi.advanceTimersByTimeAsync(100);
      await service.flush();

      expect(registerCalls).toBe(2);
      expect(states).toEqual([true]);
      expect(service.hasDeviceAccountConflict()).toBe(true);
      unsubscribe();
      await service.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  // CodeRabbit PR #106: a failed local-only start retries without auth.init().
  it('retries a failed local-only start without restoring credentials', async () => {
    vi.useFakeTimers();
    try {
      let initCalls = 0;
      const { auth } = createFakeAuth(SESSION_A, {
        init: async () => {
          initCalls += 1;
        },
      });
      const { transport } = createFakeTransport();
      const seams = createFakeSeams();
      seams.setOpenStoreFailures(1);
      const { service } = createService(auth, transport, seams.seams, {
        startRetryBaseMs: 100,
        startRetryMaxMs: 200,
      });

      service.startLocal('app-start');
      await service.flush();
      expect(seams.stores.get(LOCAL_ACCOUNT_ID)).toBeUndefined();
      expect(seams.openedStores).toEqual([LOCAL_ACCOUNT_ID]);
      expect(service.getSyncError()).not.toBeNull();

      await vi.advanceTimersByTimeAsync(100);
      await service.flush();

      expect(initCalls).toBe(0);
      expect(seams.openedStores).toEqual([LOCAL_ACCOUNT_ID, LOCAL_ACCOUNT_ID]);
      expect(seams.stores.get(LOCAL_ACCOUNT_ID)?.closed).toBe(false);
      expect(service.getSyncError()).toBeNull();
      await service.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  // CodeRabbit PR #106: onBeforeLogout stops account userdata before
  // auth.logout(); a logout failure that keeps the session must restart it.
  it('restarts account userdata after a failed logout with a retained session', async () => {
    const map = new Map<string, string>();
    map.set(BACKEND_BASE_URL_KEY, 'https://backend.example.com');
    const storage: StorageLike = {
      getItem: (key) => map.get(key) ?? null,
      setItem: (key, value) => {
        map.set(key, value);
      },
      setItemAsync: async (key, value) => {
        if (key === SESSION_RESET_KEY) throw new Error('marker write failed');
        map.set(key, value);
      },
    };
    const secrets = createMemorySecrets();
    await secrets.put(
      SESSION_SECRET_REF,
      'omp-session-v1:' +
        JSON.stringify({
          token: 'tok-a',
          accountId: 'acc-a',
          baseUrl: 'https://backend.example.com',
        }),
    );
    const auth = createBackendAuth(storage, secrets);
    await auth.init();
    expect(auth.getSession()).toEqual({ token: 'tok-a', accountId: 'acc-a' });

    const { transport, registerCalls } = createFakeTransport();
    const seams = createFakeSeams();
    const { service } = createService(auth, transport, seams.seams);
    service.start('app-start');
    await service.flush();
    expect(seams.openedStores).toEqual(['acc-a']);
    expect(seams.engines[0]?.started).toBe(true);

    // onBeforeLogout drains and stops the account runtime.
    await service.handleLogout();
    expect(seams.engines[0]?.stopped).toBe(true);
    expect(seams.stores.get('acc-a')?.closed).toBe(true);

    // Logout fails before any state change: the session stays in memory.
    await expect(auth.logout()).rejects.toThrow('marker write failed');
    expect(auth.getSession()).not.toBeNull();

    expect(shouldRestartAccountUserData(auth.getSession())).toBe(true);
    expect(recoverAfterFailedLogout(auth, service)).toBe(true);
    await service.flush();

    expect(seams.openedStores).toEqual(['acc-a', 'acc-a']);
    expect(seams.engines).toHaveLength(2);
    expect(seams.engines[1]?.started).toBe(true);
    expect(seams.engines[1]?.syncReasons).toEqual(['account-login']);
    expect(seams.stores.get('acc-a')?.closed).toBe(false);
    expect(registerCalls).toHaveLength(2);
  });

  it('does not restart account userdata when the session is already cleared', () => {
    const { auth } = createFakeAuth(null);
    const start = vi.fn();

    expect(shouldRestartAccountUserData(null)).toBe(false);
    expect(recoverAfterFailedLogout(auth, { start })).toBe(false);
    expect(start).not.toHaveBeenCalled();
  });

  // CodeRabbit PR #106: an old engine's in-flight sync round must not send old
  // outbox data to a new session's backend after a backend URL change.
  it('binds a sync round with a non-empty outbox to its backend and session', async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({
        url,
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: typeof init?.body === 'string' ? init.body : '',
      });
      const body = url.includes('/v1/sync/push')
        ? '{"results":[],"cursor":0,"generation":0}'
        : '{"changes":[],"nextCursor":0,"hasMore":false,"generation":0}';
      return {
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => body,
      } as Response;
    }) as unknown as typeof fetch;

    const { auth, setSession, setBaseUrl } = createFakeAuth(SESSION_A, {
      baseUrl: 'https://old.example.com',
    });
    const { transport } = createFakeTransport();
    let releaseRound: (() => void) | undefined;
    const roundGate = new Promise<void>((resolve) => {
      releaseRound = resolve;
    });
    let resolveFirstRound: (() => void) | undefined;
    const firstRoundDone = new Promise<void>((resolve) => {
      resolveFirstRound = resolve;
    });
    let roundCount = 0;
    let firstRoundError: string | undefined;
    const seams = createFakeSeams({
      onSync: async (api) => {
        roundCount += 1;
        const isFirst = roundCount === 1;
        if (isFirst) await roundGate;
        try {
          await api.push({
            deviceId: 'device-1',
            cursor: 0,
            generation: 0,
            ops: [{ opId: isFirst ? 'op-a-old' : 'op-b-new' }],
          } as unknown as Parameters<TransportSeam['push']>[0]);
          await api.pull(0, 100, 0);
          return { ok: true, error: null };
        } catch (error) {
          const message = error instanceof Error ? error.message : 'sync failed';
          if (isFirst) firstRoundError = message;
          return { ok: false, error: message };
        } finally {
          if (isFirst) resolveFirstRound?.();
        }
      },
    });
    const { service } = createService(auth, transport, seams.seams, {
      createTransport: (binding) =>
        createSessionBoundTransport(auth, binding, { fetchFn: fakeFetch }),
    });
    const waitFor = async (cond: () => boolean): Promise<void> => {
      for (let i = 0; i < 50 && !cond(); i += 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    };

    service.start('app-start');
    await service.flush();
    expect(seams.engines).toHaveLength(1);

    // The old engine's round is in flight when the backend URL changes and a
    // new session is issued at the new URL.
    setBaseUrl('https://new.example.com');
    setSession(SESSION_B);
    service.start('account-login');
    await service.flush();
    expect(seams.engines).toHaveLength(2);
    await waitFor(() => calls.length === 2);

    releaseRound?.();
    await firstRoundDone;
    await waitFor(() => firstRoundError !== undefined);

    // The old engine's round fails NO_TOKEN; the new engine syncs the new
    // account against the new backend with the new token only.
    expect(firstRoundError).toMatch(/no auth token available/);
    expect(calls).toHaveLength(2);
    const newBodies = calls.map((call) => call.body).join('\n');
    expect(newBodies).toContain('op-b-new');
    expect(newBodies).not.toContain('op-a-old');
    for (const call of calls) {
      expect(call.url.startsWith('https://new.example.com/')).toBe(true);
      expect(call.headers.Authorization).toBe('Bearer tok-b');
    }
    await service.dispose();
  });

  // CodeRabbit PR #106: real SyncEngine + real UserDataStore over SQLite with
  // a non-empty old outbox and distinct ops per account. Capture request
  // bodies and assert the old operation never reaches the new backend.
  it('real SyncEngine never sends old outbox ops to the new backend', async () => {
    const driver = createNodeSqliteDriver();
    const randomSource = deterministicRandomSource();
    const openStore = async (accountId: string): Promise<UserDataStore> => {
      const backend = new SqliteStorageBackend({ driver });
      const store = new UserDataStore({
        storageBackend: backend,
        randomId: createUuid4({ randomSource }),
        uuidProvider: createUuid7({ randomSource }),
      });
      await store.init(accountId);
      return store;
    };
    const storeA = await openStore('acc-a');
    const storeB = await openStore('acc-b');
    await storeA.enqueue({
      opId: 'op-old-a',
      entity: 'watchlist',
      entityKey: '["p1","movie",111]',
      fields: { profileId: 'p1', mediaType: 'movie', tmdbId: 111, addedAt: 10 },
    });
    await storeB.enqueue({
      opId: 'op-new-b',
      entity: 'watchlist',
      entityKey: '["p1","movie",222]',
      fields: { profileId: 'p1', mediaType: 'movie', tmdbId: 222, addedAt: 20 },
    });

    const requests: Array<{
      url: string;
      authorization: string | undefined;
      body: string;
      opIds: string[];
    }> = [];
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const bodyText = typeof init?.body === 'string' ? init.body : '';
      let opIds: string[] = [];
      if (url.includes('/v1/sync/push')) {
        const parsed = JSON.parse(bodyText) as { ops?: Array<{ opId: string }> };
        opIds = (parsed.ops ?? []).map((op) => op.opId);
      }
      requests.push({
        url,
        authorization: headers.Authorization,
        body: bodyText,
        opIds,
      });
      const responseBody = url.includes('/v1/sync/push')
        ? JSON.stringify({
            results: opIds.map((opId) => ({ opId, status: 'applied', seq: 1 })),
            cursor: 1,
            generation: 0,
          })
        : '{"changes":[],"nextCursor":0,"hasMore":false,"generation":0}';
      return {
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => responseBody,
      } as Response;
    }) as unknown as typeof fetch;

    const { auth, setSession, setBaseUrl } = createFakeAuth(SESSION_A, {
      baseUrl: 'https://old.example.com',
    });
    const transportA = createSessionBoundTransport(
      auth,
      { token: 'tok-a', accountId: 'acc-a', baseUrl: 'https://old.example.com' },
      { fetchFn },
    );
    const transportB = createSessionBoundTransport(
      auth,
      { token: 'tok-b', accountId: 'acc-b', baseUrl: 'https://new.example.com' },
      { fetchFn },
    );
    const engineA = new SyncEngine(storeA, transportA, { deviceId: 'device-1' });
    const engineB = new SyncEngine(storeB, transportB, { deviceId: 'device-1' });

    // The old engine's round starts with its non-empty outbox, then the URL
    // and session switch before its push request resolves.
    const oldRound = engineA.syncOnce('manual');
    setBaseUrl('https://new.example.com');
    setSession(SESSION_B);
    const newResult = await engineB.syncOnce('manual');
    const oldResult = await oldRound;

    expect(newResult.ok).toBe(true);
    expect(oldResult.ok).toBe(false);
    const newRequests = requests.filter((req) =>
      req.url.startsWith('https://new.example.com/'),
    );
    expect(newRequests.length).toBeGreaterThan(0);
    const newPushOpIds = newRequests.flatMap((req) => req.opIds);
    expect(newPushOpIds).toEqual(['op-new-b']);
    for (const req of newRequests) {
      expect(req.authorization).toBe('Bearer tok-b');
      expect(req.body).not.toContain('op-old-a');
      expect(req.body).not.toContain('"tmdbId":111');
    }
    expect(requests.some((req) => req.url.startsWith('https://old.example.com/'))).toBe(
      false,
    );
    expect(await storeA.countOutbox()).toBe(1);
    expect(await storeB.countOutbox()).toBe(0);
    storeA.close();
    storeB.close();
  });

  // Greptile PR #106: an account start must cancel a pending local-only retry
  // so it cannot switch the runtime back to the local container.
  it('cancels a pending local-only retry when account startup begins', async () => {
    vi.useFakeTimers();
    try {
      let releaseRegister: (() => void) | undefined;
      const registerGate = new Promise<void>((resolve) => {
        releaseRegister = resolve;
      });
      const { auth } = createFakeAuth(SESSION_A);
      let registerCalls = 0;
      const { transport } = createFakeTransport({
        register: async (req) => {
          registerCalls += 1;
          if (registerCalls === 1) await registerGate;
          return { status: 'registered', deviceId: req.deviceId };
        },
      });
      const seams = createFakeSeams();
      seams.setOpenStoreFailures(1);
      const { service } = createService(auth, transport, seams.seams, {
        startRetryBaseMs: 100,
        startRetryMaxMs: 200,
      });

      service.startLocal('app-start');
      await service.flush();
      expect(seams.openedStores).toEqual([LOCAL_ACCOUNT_ID]);
      expect(service.getSyncError()).not.toBeNull();

      service.start('account-login');
      // The local retry delay passes while registration is still held.
      await vi.advanceTimersByTimeAsync(100);
      releaseRegister?.();
      await service.flush();
      await Promise.resolve();

      expect(registerCalls).toBe(1);
      expect(seams.openedStores).toEqual([LOCAL_ACCOUNT_ID, 'acc-a']);
      expect(seams.stores.get(LOCAL_ACCOUNT_ID)).toBeUndefined();
      expect(seams.engines).toHaveLength(1);
      expect(seams.engines[0]?.started).toBe(true);
      expect(seams.engines[0]?.stopped).toBe(false);
      expect(service.getSyncError()).toBeNull();
      await service.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  // CodeRabbit PR #106: a local open that fails after an account start was
  // queued must not schedule a local-only retry that stops account sync.
  it('skips a local-only retry when an account start is already queued', async () => {
    vi.useFakeTimers();
    try {
      const { auth } = createFakeAuth(SESSION_A);
      let releaseRegister: (() => void) | undefined;
      const registerGate = new Promise<void>((resolve) => {
        releaseRegister = resolve;
      });
      let releaseLocalOpen: (() => void) | undefined;
      const localOpenGate = new Promise<void>((resolve) => {
        releaseLocalOpen = resolve;
      });
      const { transport } = createFakeTransport({
        register: async (req) => {
          await registerGate;
          return { status: 'registered', deviceId: req.deviceId };
        },
      });
      const seams = createFakeSeams();
      seams.setOpenStoreOverride(async (accountId) => {
        if (accountId === LOCAL_ACCOUNT_ID) {
          await localOpenGate;
          throw new Error('local open failed');
        }
      });
      const { service } = createService(auth, transport, seams.seams, {
        startRetryBaseMs: 100,
        startRetryMaxMs: 200,
      });

      service.startLocal('app-start');
      // The local open is still pending when the account start is queued.
      service.start('account-login');
      releaseLocalOpen?.();
      // Registration stays pending past the local retry delay.
      await vi.advanceTimersByTimeAsync(500);
      releaseRegister?.();
      await service.flush();
      await Promise.resolve();

      expect(seams.openedStores).toEqual([LOCAL_ACCOUNT_ID, 'acc-a']);
      expect(seams.engines).toHaveLength(1);
      expect(seams.engines[0]?.started).toBe(true);
      expect(seams.engines[0]?.stopped).toBe(false);
      expect(service.getSyncError()).toBeNull();
      expect(service.hasDeviceAccountConflict()).toBe(false);
      await service.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  // CodeRabbit PR #106: a sync result from a replaced engine must not
  // overwrite the current engine's sync error.
  it('ignores sync results from a replaced engine', async () => {
    const { auth, setSession, setBaseUrl } = createFakeAuth(SESSION_A);
    const { transport } = createFakeTransport();
    let releaseOld: (() => void) | undefined;
    const oldGate = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });
    let calls = 0;
    const seams = createFakeSeams({
      onSync: async () => {
        calls += 1;
        if (calls === 1) {
          await oldGate;
          return { ok: false, error: 'old engine failed' };
        }
        return { ok: true, error: null };
      },
    });
    const { service } = createService(auth, transport, seams.seams);

    service.start('app-start');
    await service.flush();
    expect(seams.engines).toHaveLength(1);

    setBaseUrl('https://new.example.com');
    setSession(SESSION_B);
    service.start('account-login');
    await service.flush();
    expect(seams.engines).toHaveLength(2);
    expect(service.getSyncError()).toBeNull();

    releaseOld?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(service.getSyncError()).toBeNull();
    await service.dispose();
  });
});
