/// <reference types="node" />
// WP6 service integration tests with a real SQLite driver and a fake sync
// server: bootstrap/pull gate, confirmation flow, profile creation and
// post-transfer push, decline/re-offer, and local cleanup.

import { describe, expect, it, vi } from 'vitest';
import type { SecretStore } from '@omp/torrserver';
import {
  SqliteStorageBackend,
  SyncEngine,
  UserDataStore,
  UserDataError,
  createUuid4,
  createUuid7,
  importLocalHistory,
  type Profile,
  type PushRequest,
  type PushResponse,
  type PullChange,
  type PullResponse,
  type BootstrapResponse,
  type SyncApi,
} from '@omp/userdata';
import type { BackendAuth, Session } from '../backendAuth';
import {
  clearHistory,
  flushHistory,
  getHistory,
  getHistoryBinding,
  getHistoryMode,
  initHistory,
  recordWatched,
  refreshHistory,
  removeHistory,
} from '../history';
import {
  createMemoryStorage,
  createNodeSqliteDriver,
  deterministicRandomSource,
  openLocalStore,
} from '../history.testutil';
import {
  createMobileUserData,
  type MobileUserDataSeams,
  type TransportSeam,
} from './userData';

function createMemorySecrets(): SecretStore {
  const map = new Map<string, string>();
  return {
    put: async (ref, secret) => {
      map.set(ref, secret);
    },
    get: async (ref) => map.get(ref),
    delete: async (ref) => {
      map.delete(ref);
    },
  };
}

function createFakeAuth(initial: Session | null): {
  auth: BackendAuth;
  setSession: (session: Session | null) => void;
} {
  let session = initial;
  const auth: BackendAuth = {
    getBaseUrl: () => 'https://backend.example.com',
    setBaseUrl: async () => undefined,
    requestEmailCode: async () => undefined,
    verifyEmailCode: async () => {
      throw new Error('unused');
    },
    init: async () => undefined,
    getSession: () => session,
    logout: async () => {
      session = null;
    },
  };
  return {
    auth,
    setSession(next) {
      session = next;
    },
  };
}

class FakeTransferServer implements SyncApi, TransportSeam {
  profiles: Profile[];
  readonly pushRequests: PushRequest[] = [];
  pullCalls = 0;
  failPush = false;
  private changes: PullChange[] = [];
  private cursor = 0;
  private seq = 0;
  private bootstrapped = false;

  constructor(profiles: Profile[] = []) {
    this.profiles = profiles.map((profile) => ({ ...profile }));
  }

  async bootstrap(): Promise<BootstrapResponse> {
    this.bootstrapped = true;
    return {
      snapshot: { profiles: this.profiles.map((profile) => ({ ...profile })) },
      cursor: this.cursor,
    };
  }

  async push(req: PushRequest): Promise<PushResponse> {
    if (this.failPush) throw new Error('offline');
    this.pushRequests.push(req);
    const results = req.ops.map((op) => {
      if (op.entity === 'profile') {
        const name = typeof op.fields['name'] === 'string' ? op.fields['name'] : '';
        const collision = this.profiles.some(
          (profile) =>
            profile.profileId !== op.entityKey &&
            profile.name.toLowerCase() === name.toLowerCase(),
        );
        if (collision) {
          return {
            opId: op.opId,
            status: 'rejected' as const,
            code: 'PROFILE_NAME_TAKEN',
          };
        }
      }
      const seq = (this.seq += 1);
      this.cursor = seq;
      if (op.entity === 'profile') {
        const existingIndex = this.profiles.findIndex(
          (profile) => profile.profileId === op.entityKey,
        );
        const profile = {
          ...(op.fields as unknown as Profile),
          dataEpoch:
            typeof op.fields['dataEpoch'] === 'string'
              ? op.fields['dataEpoch']
              : 'E1',
        };
        if (existingIndex >= 0) {
          this.profiles[existingIndex] = profile;
        } else {
          this.profiles.push(profile);
        }
        this.changes.push({
          entity: 'profile',
          entityKey: profile.profileId,
          fields: { ...profile },
          deleted: false,
          seq,
        });
      }
      return { opId: op.opId, status: 'applied' as const, seq };
    });
    return { results, cursor: this.cursor };
  }

  async pull(
    cursor: number,
    limit: number,
    generation: number,
  ): Promise<PullResponse> {
    this.pullCalls += 1;
    void limit;
    void generation;
    if (!this.bootstrapped) {
      this.bootstrapped = true;
      throw new UserDataError('FULL_RESYNC_REQUIRED', 'bootstrap required');
    }
    const changes = this.changes.filter((change) => change.seq > cursor);
    if (changes.length > 0) {
      return {
        changes,
        nextCursor: changes[changes.length - 1]!.seq,
        hasMore: false,
      };
    }
    // A fresh account database (cursor 0) receives the existing profiles on
    // its first pull, mirroring the server feed after bootstrap.
    if (cursor === 0 && this.profiles.length > 0) {
      const seq = Math.max(this.seq, 1);
      this.seq = seq;
      return {
        changes: this.profiles.map((profile) => ({
          entity: 'profile' as const,
          entityKey: profile.profileId,
          fields: { ...profile },
          deleted: false,
          seq,
        })),
        nextCursor: seq,
        hasMore: false,
      };
    }
    return { changes: [], nextCursor: cursor, hasMore: false };
  }

  addRemoteHistory(
    profileId: string,
    tmdbId: number,
    title: string,
    eventId: string,
  ): void {
    const seq = (this.seq += 1);
    this.cursor = seq;
    this.changes.push({
      entity: 'history',
      entityKey: eventId,
      fields: {
        eventId,
        profileId,
        mediaType: 'movie',
        tmdbId,
        title,
        season: 0,
        episode: 0,
        positionMs: 0,
        durationMs: 0,
        completed: false,
        startedAt: 6000,
        endedAt: 6000,
        deviceId: 'remote-device',
        deleted: false,
      },
      deleted: false,
      seq,
    });
  }

  async registerDevice(req: {
    deviceId: string;
    name: string;
    platform: string;
  }): Promise<{ status: 'registered'; deviceId: string }> {
    void req.name;
    void req.platform;
    return { status: 'registered', deviceId: req.deviceId };
  }
}

function targetProfile(overrides: Partial<Profile> = {}): Profile {
  return {
    profileId: '01900000-0000-7000-8000-0000000000aa',
    kind: 'adult',
    name: 'Target',
    familyVisible: true,
    dataEpoch: 'E1',
    deleted: false,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

async function seedLocal(driver: ReturnType<typeof createNodeSqliteDriver>): Promise<void> {
  const local = await openLocalStore(driver, 'local');
  await importLocalHistory(local, {
    records: [
      {
        mediaType: 'movie',
        tmdbId: 550,
        title: 'Film',
        poster: '/film.jpg',
        year: '1999',
        rating: '8.4',
        watchedAt: 2000,
      },
      {
        mediaType: 'tv',
        tmdbId: 1399,
        title: 'Show',
        poster: '/show.jpg',
        year: '2011',
        rating: '9.2',
        watchedAt: 1000,
      },
    ],
    deviceName: 'Pixel',
    now: 5000,
  });
  local.close();
}

async function waitFor<T>(
  check: () => T | undefined | null | false,
  timeoutMs = 3000,
): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = check();
    if (value !== undefined && value !== null && value !== false) {
      return value;
    }
    if (Date.now() - started > timeoutMs) {
      throw new Error('waitFor timeout');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function rawCount(
  driver: ReturnType<typeof createNodeSqliteDriver>,
  dbName: string,
  table: string,
): number {
  const db = driver.db(dbName);
  if (db === undefined) return -1;
  const row = db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as {
    c?: number;
  };
  return typeof row.c === 'number' ? row.c : -1;
}

function createServiceOptions(options: {
  driver: ReturnType<typeof createNodeSqliteDriver>;
  server: TransportSeam;
  auth: BackendAuth;
  seams?: MobileUserDataSeams;
}) {
  const randomSource = deterministicRandomSource();
  return {
    auth: options.auth,
    transport: options.server,
    driver: options.driver,
    secrets: createMemorySecrets(),
    randomSource,
    platform: 'android',
    deviceName: 'S21',
    startRetryBaseMs: 1_000_000,
    startRetryMaxMs: 1_000_000,
    ...(options.seams !== undefined ? { seams: options.seams } : {}),
  };
}

function createService(options: {
  driver: ReturnType<typeof createNodeSqliteDriver>;
  server: TransportSeam;
  auth: BackendAuth;
  seams?: MobileUserDataSeams;
}) {
  return createMobileUserData(createServiceOptions(options));
}

describe('WP6 local transfer service', () => {
  it('waits for a successful bootstrap/pull, keeps local data on decline and re-offers after logout/login', async () => {
    const driver = createNodeSqliteDriver();
    await seedLocal(driver);
    const server = new FakeTransferServer([targetProfile()]);
    const originalPull = server.pull.bind(server);
    let pullFailures = 1;
    server.pull = async (cursor, limit, generation) => {
      if (pullFailures > 0) {
        pullFailures -= 1;
        throw new Error('offline');
      }
      return originalPull(cursor, limit, generation);
    };
    const session: Session = { token: 'token-1', accountId: 'acc1' };
    const fakeAuth = createFakeAuth(session);
    const service = createService({ driver, server, auth: fakeAuth.auth });
    try {
      service.start('app-start');
      await service.flush();
      await waitFor(() => service.getSyncError() !== null);
      expect(service.getLocalTransferPrompt()).toBeNull();
      const deferred = await service.resolveLocalTransfer(
        '01900000-0000-7000-8000-0000000000aa',
      );
      expect(deferred).toEqual({ status: 'deferred', reason: 'not-ready' });
      expect(rawCount(driver, 'omp-userdata-local', 'history')).toBe(2);

      service.start('manual');
      const prompt = await waitFor(() => service.getLocalTransferPrompt());
      expect(prompt.counts).toEqual({
        history: 2,
        progress: 2,
        watchlist: 2,
        mediaMeta: 2,
      });
      expect(prompt.profiles.map((profile) => profile.profileId)).toEqual([
        '01900000-0000-7000-8000-0000000000aa',
      ]);

      service.declineLocalTransfer();
      expect(service.getLocalTransferPrompt()).toBeNull();
      service.start('manual');
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(service.getLocalTransferPrompt()).toBeNull();
      expect(rawCount(driver, 'omp-userdata-local', 'history')).toBe(2);

      await service.handleLogout();
      fakeAuth.setSession(session);
      service.start('account-login');
      const reoffered = await waitFor(() => service.getLocalTransferPrompt());
      expect(reoffered.counts.history).toBe(2);
      expect(rawCount(driver, 'omp-userdata-local', 'history')).toBe(2);
    } finally {
      await service.dispose();
    }
  });

  it('suppresses equivalent prompt refreshes after a sync round', async () => {
    const driver = createNodeSqliteDriver();
    await seedLocal(driver);
    const server = new FakeTransferServer([
      targetProfile(),
      targetProfile({
        profileId: '01900000-0000-7000-8000-0000000000bb',
        name: 'Second',
      }),
    ]);
    const fakeAuth = createFakeAuth({ token: 'token-1', accountId: 'acc1' });
    const service = createService({ driver, server, auth: fakeAuth.auth });
    try {
      service.start('app-start');
      await service.flush();
      const prompt = await waitFor(() => service.getLocalTransferPrompt());
      expect(prompt.profiles).toHaveLength(2);
      let changes = 0;
      const off = service.onLocalTransferPromptChange(() => {
        changes += 1;
      });
      service.start('manual');
      await service.flush();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(service.getLocalTransferPrompt()).toBe(prompt);
      expect(changes).toBe(0);
      off();
    } finally {
      await service.dispose();
    }
  });

  it('defers cleanup and keeps the legacy key before history initialization', async () => {
    const driver = createNodeSqliteDriver();
    await seedLocal(driver);
    const server = new FakeTransferServer([targetProfile()]);
    const fakeAuth = createFakeAuth({ token: 'token-1', accountId: 'acc1' });
    const service = createService({ driver, server, auth: fakeAuth.auth });
    try {
      service.start('app-start');
      await service.flush();
      const prompt = await waitFor(() => service.getLocalTransferPrompt());
      let legacyDeletes = 0;
      const result = await service.resolveLocalTransfer(
        prompt.profiles[0]!.profileId,
        {
          deleteLegacyHistory: async () => {
            legacyDeletes += 1;
          },
        },
      );
      expect(result).toEqual({ status: 'deferred', reason: 'not-ready' });
      expect(legacyDeletes).toBe(0);
      expect(rawCount(driver, 'omp-userdata-local', 'history')).toBe(2);
    } finally {
      await service.dispose();
    }
  });

  it('recovers transfer readiness from an automatic engine retry without a manual start', async () => {
    const driver = createNodeSqliteDriver();
    await seedLocal(driver);
    const server = new FakeTransferServer([targetProfile()]);
    const originalPull = server.pull.bind(server);
    let pullFailures = 1;
    server.pull = async (cursor, limit, generation) => {
      if (pullFailures > 0) {
        pullFailures -= 1;
        throw new Error('offline');
      }
      return originalPull(cursor, limit, generation);
    };
    const fakeAuth = createFakeAuth({ token: 'token-1', accountId: 'acc1' });
    const randomSource = deterministicRandomSource();
    const backend = new SqliteStorageBackend({ driver });
    const uuid4 = createUuid4({ randomSource });
    const uuid7 = createUuid7({ randomSource });
    const seams: MobileUserDataSeams = {
      async openStore(accountId) {
        const store = new UserDataStore({
          storageBackend: backend,
          randomId: uuid4,
          uuidProvider: uuid7,
        });
        await store.init(accountId);
        return store;
      },
      createEngine(store, api, engineOpts) {
        return new SyncEngine(store as unknown as UserDataStore, api, {
          ...engineOpts,
          backoffMs: 5,
          intervalMs: 60_000,
        });
      },
      async deleteDatabase(accountId) {
        await backend.deleteDatabase(accountId);
      },
    };
    const service = createService({
      driver,
      server,
      auth: fakeAuth.auth,
      seams,
    });
    try {
      service.start('app-start');
      await service.flush();
      await waitFor(() => service.getSyncError() !== null);
      expect(service.getLocalTransferPrompt()).toBeNull();
      const prompt = await waitFor(() => service.getLocalTransferPrompt());
      expect(prompt.counts).toEqual({
        history: 2,
        progress: 2,
        watchlist: 2,
        mediaMeta: 2,
      });
      const transferred = await service.resolveLocalTransfer(
        prompt.profiles[0]!.profileId,
      );
      expect(transferred.status).toBe('transferred');
    } finally {
      await service.dispose();
    }
  });

  it('transfers on confirmation, deletes the local database and pushes epoch-stamped add ops', async () => {
    const driver = createNodeSqliteDriver();
    await seedLocal(driver);
    const server = new FakeTransferServer([targetProfile()]);
    const fakeAuth = createFakeAuth({ token: 'token-1', accountId: 'acc1' });
    const service = createService({ driver, server, auth: fakeAuth.auth });
    try {
      const store = await service.getLocalHistoryStore();
      await initHistory({ storage: createMemoryStorage(), store });
      service.start('app-start');
      await service.flush();
      const prompt = await waitFor(() => service.getLocalTransferPrompt());
      expect(prompt.profiles).toHaveLength(1);
      let legacyDeletes = 0;
      const result = await service.resolveLocalTransfer(
        '01900000-0000-7000-8000-0000000000aa',
        {
          deleteLegacyHistory: async () => {
            legacyDeletes += 1;
          },
        },
      );
      expect(result).toMatchObject({
        status: 'transferred',
        already: false,
        localDeleted: true,
        counts: {
          history: 2,
          progress: 2,
          watchlist: 2,
          mediaMeta: 2,
          outbox: 6,
        },
      });
      expect(legacyDeletes).toBe(1);
      expect(driver.db('omp-userdata-local')).toBeUndefined();
      expect(rawCount(driver, 'omp-userdata-acc1', 'history')).toBe(2);
      expect(rawCount(driver, 'omp-userdata-acc1', 'progress')).toBe(2);
      expect(rawCount(driver, 'omp-userdata-acc1', 'watchlist')).toBe(2);
      expect(rawCount(driver, 'omp-userdata-acc1', 'mediaMeta')).toBe(2);

      const pushed = await waitFor(() => {
        const ops = server.pushRequests
          .flatMap((request) => request.ops)
          .filter((op) => op.entity !== 'profile');
        return ops.length >= 6 ? ops : undefined;
      });
      const historyOps = pushed.filter((op) => op.entity === 'history');
      const progressOps = pushed.filter((op) => op.entity === 'progress');
      const watchlistOps = pushed.filter((op) => op.entity === 'watchlist');
      expect(historyOps).toHaveLength(2);
      expect(progressOps).toHaveLength(2);
      expect(watchlistOps).toHaveLength(2);
      for (const op of [...historyOps, ...progressOps]) {
        expect(op.intent).toBe('add');
        expect(op.profileDataEpoch).toBe('E1');
        expect(op.fields['profileId']).toBe(
          '01900000-0000-7000-8000-0000000000aa',
        );
      }
      for (const op of watchlistOps) {
        expect(op.intent).toBe('add');
        expect(op.profileDataEpoch).toBeUndefined();
        expect(op.fields['status']).toBe('watching');
      }
      await waitFor(
        () =>
          rawCount(driver, 'omp-userdata-acc1', 'outbox') === 0 || undefined,
      );
    } finally {
      await service.dispose();
    }
  });

  it('defers transfer while a local destructive history retry is still blocked', async () => {
    let failHistorySql = false;
    const driver = createNodeSqliteDriver({
      shouldFail: (sql) => failHistorySql && sql.includes('history'),
    });
    await seedLocal(driver);
    const server = new FakeTransferServer([targetProfile()]);
    const fakeAuth = createFakeAuth({ token: 'token-1', accountId: 'acc1' });
    const service = createService({ driver, server, auth: fakeAuth.auth });
    try {
      service.start('app-start');
      await service.flush();
      const prompt = await waitFor(() => service.getLocalTransferPrompt());
      const store = await service.getLocalHistoryStore();
      await initHistory({ storage: createMemoryStorage(), store });
      failHistorySql = true;
      clearHistory();
      await flushHistory();
      const result = await service.resolveLocalTransfer(
        prompt.profiles[0]!.profileId,
      );
      expect(result).toEqual({ status: 'deferred', reason: 'not-ready' });
      expect(driver.db('omp-userdata-local')).toBeDefined();
    } finally {
      failHistorySql = false;
      await refreshHistory();
      await flushHistory();
      await service.dispose();
    }
  });

  it('maps a conflicting local profile to the server profile and then transfers', async () => {
    const driver = createNodeSqliteDriver();
    await seedLocal(driver);
    const server = new FakeTransferServer([]);
    const fakeAuth = createFakeAuth({ token: 'token-1', accountId: 'acc1' });
    const service = createService({ driver, server, auth: fakeAuth.auth });
    try {
      service.start('app-start');
      await service.flush();
      const initial = await waitFor(() => service.getLocalTransferPrompt());
      expect(initial.profiles).toEqual([]);

      const serverProfile = targetProfile({
        profileId: '01900000-0000-7000-8000-0000000000bb',
        name: 'Мой профиль',
        dataEpoch: 'ES',
      });
      server.profiles.push(serverProfile);
      await service.createTransferProfile();
      const conflict = await waitFor(() => {
        const prompt = service.getLocalTransferPrompt();
        return prompt?.reconciliation !== undefined ? prompt : undefined;
      });
      expect(conflict.profiles.map((profile) => profile.profileId)).toEqual([
        serverProfile.profileId,
      ]);
      expect(conflict.reconciliation?.localName).toBe('Мой профиль');
      expect(
        conflict.reconciliation?.candidates.map((profile) => profile.profileId),
      ).toEqual([serverProfile.profileId]);

      const resolved = await service.resolveTransferReconciliation({
        kind: 'map',
        serverProfileId: serverProfile.profileId,
        targetFamilyVisible: true,
      });
      expect(resolved.status).toBe('resolved');
      const mapped = await waitFor(() => {
        const prompt = service.getLocalTransferPrompt();
        return prompt !== null && prompt.reconciliation === undefined
          ? prompt
          : undefined;
      });
      expect(mapped.profiles.map((profile) => profile.profileId)).toEqual([
        serverProfile.profileId,
      ]);

      const transferred = await service.resolveLocalTransfer(
        serverProfile.profileId,
      );
      expect(transferred.status).toBe('transferred');
      if (transferred.status !== 'transferred') return;
      expect(transferred.counts.history).toBe(2);
      const pushed = await waitFor(() => {
        const ops = server.pushRequests
          .flatMap((request) => request.ops)
          .filter((op) => op.entity !== 'profile');
        return ops.length >= 6 ? ops : undefined;
      });
      expect(
        pushed.every(
          (op) =>
            op.fields['profileId'] === serverProfile.profileId &&
            (op.entity === 'watchlist' || op.profileDataEpoch === 'ES'),
        ),
      ).toBe(true);
    } finally {
      await service.dispose();
    }
  });

  it('offers profile creation when the account has no profile and then transfers', async () => {
    const driver = createNodeSqliteDriver();
    await seedLocal(driver);
    const server = new FakeTransferServer([]);
    const fakeAuth = createFakeAuth({ token: 'token-1', accountId: 'acc1' });
    const service = createService({ driver, server, auth: fakeAuth.auth });
    try {
      service.start('app-start');
      await service.flush();
      const initial = await waitFor(() => service.getLocalTransferPrompt());
      expect(initial.profiles).toEqual([]);
      await service.createTransferProfile();
      const prompt = await waitFor(() => service.getLocalTransferPrompt());
      expect(prompt.profiles).toHaveLength(1);
      const target = prompt.profiles[0]!;
      expect(target.name).toBe('Мой профиль');
      expect(target.dataEpoch).toBe('E1');

      const result = await service.resolveLocalTransfer(target.profileId);
      expect(result.status).toBe('transferred');
      if (result.status !== 'transferred') return;
      expect(result.counts.history).toBe(2);
      const pushed = await waitFor(() => {
        const ops = server.pushRequests
          .flatMap((request) => request.ops)
          .filter((op) => op.entity !== 'profile');
        return ops.length >= 6 ? ops : undefined;
      });
      expect(pushed).toHaveLength(6);
      expect(
        pushed.every((op) => op.fields['profileId'] === target.profileId),
      ).toBe(true);
      expect(rawCount(driver, 'omp-userdata-local', 'outbox')).toBe(-1);
    } finally {
      await service.dispose();
    }
  });

  it('retries local cleanup on the next sync after a failed local delete without duplicates', async () => {
    const driver = createNodeSqliteDriver();
    await seedLocal(driver);
    const server = new FakeTransferServer([targetProfile()]);
    const fakeAuth = createFakeAuth({ token: 'token-1', accountId: 'acc1' });
    const randomSource = deterministicRandomSource();
    const backend = new SqliteStorageBackend({ driver });
    const uuid4 = createUuid4({ randomSource });
    const uuid7 = createUuid7({ randomSource });
    let failLocalDelete = true;
    const seams: MobileUserDataSeams = {
      async openStore(accountId) {
        const store = new UserDataStore({
          storageBackend: backend,
          randomId: uuid4,
          uuidProvider: uuid7,
        });
        await store.init(accountId);
        return store;
      },
      createEngine(store, api, engineOpts) {
        return new SyncEngine(
          store as unknown as UserDataStore,
          api,
          engineOpts,
        );
      },
      async deleteDatabase(accountId) {
        if (accountId === 'local' && failLocalDelete) {
          failLocalDelete = false;
          throw new Error('delete failed');
        }
        await backend.deleteDatabase(accountId);
      },
    };
    const service = createService({
      driver,
      server,
      auth: fakeAuth.auth,
      seams,
    });
    try {
      service.start('app-start');
      await service.flush();
      const prompt = await waitFor(() => service.getLocalTransferPrompt());
      const result = await service.resolveLocalTransfer(prompt.profiles[0]!.profileId);
      expect(result).toMatchObject({
        status: 'transferred',
        already: false,
        localDeleted: false,
      });
      expect(driver.db('omp-userdata-local')).toBeDefined();

      await waitFor(
        () => (driver.db('omp-userdata-local') === undefined ? true : undefined),
      );
      const pushed = await waitFor(() => {
        const ops = server.pushRequests
          .flatMap((request) => request.ops)
          .filter((op) => op.entity !== 'profile');
        return ops.length >= 6 ? ops : undefined;
      });
      expect(pushed).toHaveLength(6);
      await waitFor(
        () =>
          rawCount(driver, 'omp-userdata-acc1', 'outbox') === 0 || undefined,
      );
      expect(rawCount(driver, 'omp-userdata-acc1', 'history')).toBe(2);
      expect(rawCount(driver, 'omp-userdata-acc1', 'progress')).toBe(2);
      expect(rawCount(driver, 'omp-userdata-acc1', 'watchlist')).toBe(2);
    } finally {
      await service.dispose();
    }
  });

  it('runs one transfer and one cleanup for two parallel confirmations', async () => {
    const driver = createNodeSqliteDriver();
    await seedLocal(driver);
    const server = new FakeTransferServer([targetProfile()]);
    const fakeAuth = createFakeAuth({ token: 'token-1', accountId: 'acc1' });
    const service = createService({ driver, server, auth: fakeAuth.auth });
    try {
      const store = await service.getLocalHistoryStore();
      await initHistory({ storage: createMemoryStorage(), store });
      service.start('app-start');
      await service.flush();
      const prompt = await waitFor(() => service.getLocalTransferPrompt());
      const targetId = prompt.profiles[0]!.profileId;
      let legacyDeletes = 0;
      const deleteLegacyHistory = async (): Promise<void> => {
        legacyDeletes += 1;
      };
      const first = service.resolveLocalTransfer(targetId, {
        deleteLegacyHistory,
      });
      const second = service.resolveLocalTransfer(targetId, {
        deleteLegacyHistory,
      });
      const [firstResult, secondResult] = await Promise.all([first, second]);
      expect(firstResult).toMatchObject({
        status: 'transferred',
        already: false,
        localDeleted: true,
        counts: { history: 2, outbox: 6 },
      });
      expect(secondResult).toBe(firstResult);
      expect(legacyDeletes).toBe(1);
      expect(driver.db('omp-userdata-local')).toBeUndefined();

      const pushed = await waitFor(() => {
        const ops = server.pushRequests
          .flatMap((request) => request.ops)
          .filter((op) => op.entity !== 'profile');
        return ops.length >= 6 ? ops : undefined;
      });
      expect(pushed).toHaveLength(6);
      await waitFor(
        () =>
          rawCount(driver, 'omp-userdata-acc1', 'outbox') === 0 || undefined,
      );
      expect(rawCount(driver, 'omp-userdata-acc1', 'history')).toBe(2);
      expect(rawCount(driver, 'omp-userdata-acc1', 'progress')).toBe(2);
      expect(rawCount(driver, 'omp-userdata-acc1', 'watchlist')).toBe(2);
      // The lock is released after the run settles: a later call works again.
      const after = await service.resolveLocalTransfer(targetId);
      expect(after).toMatchObject({
        status: 'transferred',
        already: true,
        localDeleted: true,
      });
    } finally {
      await service.dispose();
    }
  });

  it('switches the history facade to the account container after transfer', async () => {
    const driver = createNodeSqliteDriver();
    await seedLocal(driver);
    const server = new FakeTransferServer([targetProfile()]);
    const fakeAuth = createFakeAuth({ token: 'token-1', accountId: 'acc1' });
    const service = createService({ driver, server, auth: fakeAuth.auth });
    try {
      const store = await service.getLocalHistoryStore();
      const storage = createMemoryStorage();
      await initHistory({ storage, store });
      service.start('app-start');
      await service.flush();
      const prompt = await waitFor(() => service.getLocalTransferPrompt());
      const result = await service.resolveLocalTransfer(
        prompt.profiles[0]!.profileId,
      );
      expect(result).toMatchObject({
        status: 'transferred',
        localDeleted: true,
      });
      expect(getHistoryMode()).toBe('account');
      expect(driver.db('omp-userdata-local')).toBeUndefined();
      expect(getHistory().map((item) => item.key)).toEqual([
        'movie:550',
        'tv:1399',
      ]);

      recordWatched({
        key: 'movie:680',
        kind: 'movie',
        id: 680,
        title: 'New Film',
        poster: null,
        year: '1994',
        rating: '8.9',
      });
      await flushHistory();
      await waitFor(() =>
        rawCount(driver, 'omp-userdata-acc1', 'history') === 3 ? true : undefined,
      );
      expect(getHistory().map((item) => item.key)).toEqual([
        'movie:680',
        'movie:550',
        'tv:1399',
      ]);
      expect(getHistory()[0]?.title).toBe('New Film');
      expect(rawCount(driver, 'omp-userdata-acc1', 'mediaMeta')).toBe(3);
      expect(driver.db('omp-userdata-local')).toBeUndefined();

      removeHistory('movie:550');
      await flushHistory();
      expect(getHistory().map((item) => item.key)).toEqual([
        'movie:680',
        'tv:1399',
      ]);
      const rows = driver
        .db('omp-userdata-acc1')!
        .prepare('SELECT data FROM history')
        .all() as { data: string }[];
      const removed = rows
        .map((row) => JSON.parse(row.data) as { tmdbId?: number; deleted?: boolean })
        .find((row) => row.tmdbId === 550);
      expect(removed?.deleted).toBe(true);
    } finally {
      await service.dispose();
    }
  });

  it('queues watches across an overlapping sync refresh during an in-flight transfer', async () => {
    const driver = createNodeSqliteDriver();
    await seedLocal(driver);
    const server = new FakeTransferServer([targetProfile()]);
    const fakeAuth = createFakeAuth({ token: 'token-1', accountId: 'acc1' });
    const randomSource = deterministicRandomSource();
    const backend = new SqliteStorageBackend({ driver });
    const uuid4 = createUuid4({ randomSource });
    const uuid7 = createUuid7({ randomSource });
    let deleteReached: (() => void) | undefined;
    let releaseDelete: (() => void) | undefined;
    const deleteStarted = new Promise<void>((resolve) => {
      deleteReached = resolve;
    });
    const deleteGate = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });
    const seams: MobileUserDataSeams = {
      async openStore(accountId) {
        const store = new UserDataStore({
          storageBackend: backend,
          randomId: uuid4,
          uuidProvider: uuid7,
        });
        await store.init(accountId);
        return store;
      },
      createEngine(store, api, engineOpts) {
        return new SyncEngine(store as unknown as UserDataStore, api, engineOpts);
      },
      async deleteDatabase(accountId) {
        if (accountId === 'local') {
          deleteReached?.();
          await deleteGate;
        }
        await backend.deleteDatabase(accountId);
      },
    };
    const service = createService({
      driver,
      server,
      auth: fakeAuth.auth,
      seams,
    });
    try {
      const store = await service.getLocalHistoryStore();
      const storage = createMemoryStorage();
      await initHistory({ storage, store });
      service.start('app-start');
      await service.flush();
      const prompt = await waitFor(() => service.getLocalTransferPrompt());
      const transferPromise = service.resolveLocalTransfer(
        prompt.profiles[0]!.profileId,
      );
      await deleteStarted;
      // A sync round finishes while the transfer is still inside cleanup; its
      // prompt refresh must not resume the queue before the account rebind.
      service.start('manual');
      await waitFor(() =>
        server.pullCalls >= 2 ? true : undefined,
      );
      recordWatched({
        key: 'movie:999',
        kind: 'movie',
        id: 999,
        title: 'In flight',
        poster: null,
        year: '2020',
        rating: '7.5',
      });
      recordWatched({
        key: 'movie:1000',
        kind: 'movie',
        id: 1000,
        title: 'During refresh',
        poster: null,
        year: '2021',
        rating: '7.9',
      });
      releaseDelete?.();
      const result = await transferPromise;
      expect(result).toMatchObject({
        status: 'transferred',
        localDeleted: true,
      });
      expect(getHistoryMode()).toBe('account');
      expect(driver.db('omp-userdata-local')).toBeUndefined();
      expect(rawCount(driver, 'omp-userdata-acc1', 'history')).toBe(4);
      expect(getHistory().map((item) => item.key)).toEqual([
        'movie:1000',
        'movie:999',
        'movie:550',
        'tv:1399',
      ]);
      expect(service.getLocalTransferPrompt()).toBeNull();
    } finally {
      await service.dispose();
    }
  });

  it('defers transfer and keeps the legacy key while history migration is pending', async () => {
    const driver = createNodeSqliteDriver();
    await seedLocal(driver);
    const server = new FakeTransferServer([targetProfile()]);
    const fakeAuth = createFakeAuth({ token: 'token-1', accountId: 'acc1' });
    const service = createService({ driver, server, auth: fakeAuth.auth });
    try {
      const store = await service.getLocalHistoryStore();
      const memory = createMemoryStorage({
        'omp.history.v1': JSON.stringify([
          {
            key: 'movie:1',
            kind: 'movie',
            id: 1,
            title: 'Legacy',
            poster: null,
            year: '2001',
            rating: '7.0',
            watchedAt: 100,
          },
        ]),
      });
      const storage = {
        ...memory,
        preFailures: (key: string) => key === 'omp.history.v1',
      };
      await initHistory({ storage, store });
      service.start('app-start');
      await service.flush();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(service.getLocalTransferPrompt()).toBeNull();
      let legacyDeletes = 0;
      const result = await service.resolveLocalTransfer(
        '01900000-0000-7000-8000-0000000000aa',
        {
          deleteLegacyHistory: async () => {
            legacyDeletes += 1;
          },
        },
      );
      expect(result).toEqual({ status: 'deferred', reason: 'not-ready' });
      expect(legacyDeletes).toBe(0);
      expect(memory.dump().has('omp.history.v1')).toBe(true);
      expect(rawCount(driver, 'omp-userdata-local', 'history')).toBe(2);
    } finally {
      await service.dispose();
    }
  });

  it('switches the facade back to a fresh local container after logout', async () => {
    const driver = createNodeSqliteDriver();
    await seedLocal(driver);
    const server = new FakeTransferServer([targetProfile()]);
    const fakeAuth = createFakeAuth({ token: 'token-1', accountId: 'acc1' });
    const service = createService({ driver, server, auth: fakeAuth.auth });
    try {
      const store = await service.getLocalHistoryStore();
      await initHistory({ storage: createMemoryStorage(), store });
      service.start('app-start');
      await service.flush();
      const prompt = await waitFor(() => service.getLocalTransferPrompt());
      const result = await service.resolveLocalTransfer(
        prompt.profiles[0]!.profileId,
      );
      expect(result.status).toBe('transferred');
      expect(getHistoryMode()).toBe('account');

      await service.handleLogout();
      expect(getHistoryMode()).toBe('account');
      service.startLocal('app-start');
      await service.flush();
      await waitFor(() =>
        getHistoryMode() === 'local' && getHistory().length === 0
          ? true
          : undefined,
      );
      expect(driver.db('omp-userdata-local')).toBeDefined();
      expect(driver.db('omp-userdata-acc1')).toBeUndefined();
      expect(getHistory()).toEqual([]);
    } finally {
      await service.dispose();
    }
  });

  it('keeps the facade on the account container when local delete fails and retries cleanup', async () => {
    const driver = createNodeSqliteDriver();
    await seedLocal(driver);
    const server = new FakeTransferServer([targetProfile()]);
    const fakeAuth = createFakeAuth({ token: 'token-1', accountId: 'acc1' });
    const randomSource = deterministicRandomSource();
    const backend = new SqliteStorageBackend({ driver });
    const uuid4 = createUuid4({ randomSource });
    const uuid7 = createUuid7({ randomSource });
    let failLocalDelete = true;
    const seams: MobileUserDataSeams = {
      async openStore(accountId) {
        const store = new UserDataStore({
          storageBackend: backend,
          randomId: uuid4,
          uuidProvider: uuid7,
        });
        await store.init(accountId);
        return store;
      },
      createEngine(store, api, engineOpts) {
        return new SyncEngine(
          store as unknown as UserDataStore,
          api,
          engineOpts,
        );
      },
      async deleteDatabase(accountId) {
        if (accountId === 'local' && failLocalDelete) {
          failLocalDelete = false;
          throw new Error('delete failed');
        }
        await backend.deleteDatabase(accountId);
      },
    };
    const service = createService({
      driver,
      server,
      auth: fakeAuth.auth,
      seams,
    });
    try {
      const store = await service.getLocalHistoryStore();
      await initHistory({ storage: createMemoryStorage(), store });
      service.start('app-start');
      await service.flush();
      const prompt = await waitFor(() => service.getLocalTransferPrompt());
      const result = await service.resolveLocalTransfer(
        prompt.profiles[0]!.profileId,
      );
      expect(result).toMatchObject({
        status: 'transferred',
        localDeleted: false,
      });
      expect(getHistoryMode()).toBe('account');
      expect(getHistory().map((item) => item.key)).toEqual([
        'movie:550',
        'tv:1399',
      ]);

      await waitFor(() =>
        driver.db('omp-userdata-local') === undefined ? true : undefined,
      );
      expect(getHistoryMode()).toBe('account');
      expect(getHistory().map((item) => item.key)).toEqual([
        'movie:550',
        'tv:1399',
      ]);

      recordWatched({
        key: 'movie:777',
        kind: 'movie',
        id: 777,
        title: 'After retry',
        poster: null,
        year: '2021',
        rating: '7.1',
      });
      await flushHistory();
      await waitFor(() =>
        rawCount(driver, 'omp-userdata-acc1', 'history') === 3 ? true : undefined,
      );
      expect(getHistoryMode()).toBe('account');
      expect(getHistory()[0]?.key).toBe('movie:777');
      expect(driver.db('omp-userdata-local')).toBeUndefined();
      expect(rawCount(driver, 'omp-userdata-acc1', 'history')).toBe(3);
    } finally {
      await service.dispose();
    }
  });

  it('keeps the account binding when a cold restart initializes history before account sync', async () => {
    const driver = createNodeSqliteDriver();
    await seedLocal(driver);
    const server = new FakeTransferServer([targetProfile()]);
    const firstAuth = createFakeAuth({
      token: 'token-1',
      accountId: 'acc1',
    });
    const first = createService({ driver, server, auth: firstAuth.auth });
    try {
      first.start('app-start');
      await first.flush();
      const prompt = await waitFor(() => first.getLocalTransferPrompt());
      const result = await first.resolveLocalTransfer(
        prompt.profiles[0]!.profileId,
      );
      expect(result).toMatchObject({ status: 'transferred', localDeleted: true });
    } finally {
      await first.dispose();
    }

    vi.resetModules();
    const freshHistory = await import('../history');
    const freshUserData = await import('./userData');
    const fakeAuth = createFakeAuth({ token: 'token-2', accountId: 'acc1' });
    const service = freshUserData.createMobileUserData(
      createServiceOptions({ driver, server, auth: fakeAuth.auth }),
    );
    try {
      const store = await service.getLocalHistoryStore();
      await freshHistory.initHistory({
        storage: createMemoryStorage(),
        store,
      });
      service.start('app-start');
      await service.flush();
      await waitFor(() =>
        freshHistory.getHistoryMode() === 'account' &&
        freshHistory.getHistory().length === 2 &&
        driver.db('omp-userdata-local') === undefined
          ? true
          : undefined,
      );
      expect(freshHistory.getHistoryMode()).toBe('account');
      expect(freshHistory.getHistory().map((item) => item.key)).toEqual([
        'movie:550',
        'tv:1399',
      ]);
      expect(driver.db('omp-userdata-local')).toBeUndefined();
      expect(service.getLocalTransferPrompt()).toBeNull();
    } finally {
      await service.dispose();
    }
  });

  it('keeps the account binding when cleanup runs before history initialization after restart', async () => {
    const driver = createNodeSqliteDriver();
    await seedLocal(driver);
    const server = new FakeTransferServer([targetProfile()]);
    const firstAuth = createFakeAuth({
      token: 'token-1',
      accountId: 'acc1',
    });
    const first = createService({ driver, server, auth: firstAuth.auth });
    try {
      first.start('app-start');
      await first.flush();
      const prompt = await waitFor(() => first.getLocalTransferPrompt());
      const result = await first.resolveLocalTransfer(
        prompt.profiles[0]!.profileId,
      );
      expect(result).toMatchObject({ status: 'transferred', localDeleted: true });
    } finally {
      await first.dispose();
    }

    vi.resetModules();
    const freshHistory = await import('../history');
    const freshUserData = await import('./userData');
    const fakeAuth = createFakeAuth({ token: 'token-2', accountId: 'acc1' });
    const service = freshUserData.createMobileUserData(
      createServiceOptions({ driver, server, auth: fakeAuth.auth }),
    );
    try {
      service.start('app-start');
      await service.flush();
      await waitFor(() =>
        freshHistory.getHistoryMode() === 'account' &&
        freshHistory.getHistory().length === 2
          ? true
          : undefined,
      );
      expect(driver.db('omp-userdata-local')).toBeUndefined();

      const store = await service.getLocalHistoryStore();
      expect(store).toBe(freshHistory.getHistoryBinding()?.store);
      // Watches recorded against the early account binding must survive init.
      freshHistory.recordWatched({
        key: 'movie:701',
        kind: 'movie',
        id: 701,
        title: 'Before init 1',
        poster: null,
        year: '2020',
        rating: '7.1',
      });
      freshHistory.recordWatched({
        key: 'movie:702',
        kind: 'movie',
        id: 702,
        title: 'Before init 2',
        poster: null,
        year: '2021',
        rating: '7.2',
      });
      await freshHistory.initHistory({
        storage: createMemoryStorage(),
        store,
      });
      expect(freshHistory.getHistoryMode()).toBe('account');
      await waitFor(() =>
        rawCount(driver, 'omp-userdata-acc1', 'history') === 4 ? true : undefined,
      );
      expect(freshHistory.getHistory()).toHaveLength(4);
      expect(freshHistory.getHistory().map((item) => item.key)).toEqual(
        expect.arrayContaining([
          'movie:702',
          'movie:701',
          'movie:550',
          'tv:1399',
        ]),
      );
      expect(driver.db('omp-userdata-local')).toBeUndefined();

      freshHistory.recordWatched({
        key: 'movie:888',
        kind: 'movie',
        id: 888,
        title: 'Restart watch',
        poster: null,
        year: '2022',
        rating: '7.8',
      });
      await freshHistory.flushHistory();
      await waitFor(() =>
        rawCount(driver, 'omp-userdata-acc1', 'history') === 5 ? true : undefined,
      );
      await waitFor(() =>
        driver.db('omp-userdata-local') === undefined ? true : undefined,
      );
      expect(driver.db('omp-userdata-local')).toBeUndefined();
    } finally {
      await service.dispose();
    }
  });

  it('rebinds history to a reopened account store after a failed logout', async () => {
    const driver = createNodeSqliteDriver();
    await seedLocal(driver);
    const server = new FakeTransferServer([targetProfile()]);
    const fakeAuth = createFakeAuth({ token: 'token-1', accountId: 'acc1' });
    const service = createService({ driver, server, auth: fakeAuth.auth });
    try {
      service.start('app-start');
      await service.flush();
      const prompt = await waitFor(() => service.getLocalTransferPrompt());
      server.failPush = true;
      const result = await service.resolveLocalTransfer(
        prompt.profiles[0]!.profileId,
      );
      expect(result).toMatchObject({
        status: 'transferred',
        localDeleted: true,
      });
      const previousStore = getHistoryBinding()?.store;
      expect(previousStore).toBeDefined();

      const outcome = await service.handleLogout();
      expect(outcome.state).toBe('unpushed');
      service.start('account-login');
      await service.flush();
      await waitFor(() => {
        const binding = getHistoryBinding();
        return binding !== null && binding.store !== previousStore
          ? binding
          : undefined;
      });
      expect(getHistoryMode()).toBe('account');

      recordWatched({
        key: 'movie:777',
        kind: 'movie',
        id: 777,
        title: 'After failed logout',
        poster: null,
        year: '2021',
        rating: '7.2',
      });
      await flushHistory();
      await waitFor(() =>
        rawCount(driver, 'omp-userdata-acc1', 'history') === 3 ? true : undefined,
      );
      expect(getHistory()[0]?.key).toBe('movie:777');
    } finally {
      await service.dispose();
    }
  });

  it('imports the legacy key into the bound account profile with outbox ops', async () => {
    const driver = createNodeSqliteDriver();
    await seedLocal(driver);
    // A local container that never imported the legacy key must not mark the
    // account as migrated, so a later legacy import still runs.
    driver.db('omp-userdata-local')?.prepare("DELETE FROM meta WHERE key = 'localHistoryMigrationV1'").run();
    const secondProfile = targetProfile({
      profileId: '01900000-0000-7000-8000-0000000000bb',
      name: 'Second',
      createdAt: 2,
      updatedAt: 2,
    });
    const server = new FakeTransferServer([targetProfile(), secondProfile]);
    const firstAuth = createFakeAuth({
      token: 'token-1',
      accountId: 'acc1',
    });
    const first = createService({ driver, server, auth: firstAuth.auth });
    try {
      first.start('app-start');
      await first.flush();
      const prompt = await waitFor(() => first.getLocalTransferPrompt());
      expect(prompt.profiles).toHaveLength(2);
      const result = await first.resolveLocalTransfer(
        '01900000-0000-7000-8000-0000000000bb',
      );
      expect(result).toMatchObject({ status: 'transferred', localDeleted: true });
    } finally {
      await first.dispose();
    }

    vi.resetModules();
    const freshHistory = await import('../history');
    const freshUserData = await import('./userData');
    const fakeAuth = createFakeAuth({ token: 'token-2', accountId: 'acc1' });
    const service = freshUserData.createMobileUserData(
      createServiceOptions({ driver, server, auth: fakeAuth.auth }),
    );
    try {
      const store = await service.getLocalHistoryStore();
      let legacyDeletes = 0;
      let preloadFailed = true;
      const baseStorage = createMemoryStorage({
        'omp.history.v1': JSON.stringify([
          {
            key: 'movie:909',
            kind: 'movie',
            id: 909,
            title: 'Legacy after bind',
            poster: null,
            year: '2019',
            rating: '7.5',
            watchedAt: 5000,
          },
        ]),
      });
      const storage = {
        ...baseStorage,
        preFailures: (key: string) =>
          key === 'omp.history.v1' && preloadFailed,
        retryRead: async (key: string) => {
          preloadFailed = false;
          return baseStorage.getItem(key);
        },
      };
      await freshHistory.initHistory({
        storage,
        store,
        deleteLegacyKey: async () => {
          legacyDeletes += 1;
          await baseStorage.removeItemAsync?.('omp.history.v1');
        },
      });
      expect(freshHistory.isHistoryMigrationPending()).toBe(true);
      freshHistory.getHistory();
      await waitFor(() =>
        freshHistory.isHistoryMigrationPending() === false ? true : undefined,
      );
      expect(legacyDeletes).toBe(1);
      expect(baseStorage.dump().has('omp.history.v1')).toBe(false);
      await waitFor(() =>
        rawCount(driver, 'omp-userdata-acc1', 'history') === 3
          ? true
          : undefined,
      );
      const rows = driver
        .db('omp-userdata-acc1')
        ?.prepare('SELECT profile_id, data FROM history')
        .all() as Array<{ profile_id?: string; data?: string }> | undefined;
      const legacyRow = rows?.find(
        (item) =>
          (JSON.parse(item.data ?? '{}') as { tmdbId?: number }).tmdbId ===
          909,
      );
      expect(legacyRow?.profile_id).toBe('01900000-0000-7000-8000-0000000000bb');
      const pending = await store.pendingOps(20);
      const importedOp = pending.find(
        (op) =>
          op.entity === 'history' &&
          (op.fields as { tmdbId?: number }).tmdbId === 909,
      );
      expect(importedOp).toBeDefined();
      expect(importedOp?.profileDataEpoch).toBe('E1');
      expect(freshHistory.getHistory().map((item) => item.key)).toContain(
        'movie:909',
      );
    } finally {
      await service.dispose();
    }
  });

  it('rebinds history to the selected profile after an empty-outbox logout', async () => {
    const driver = createNodeSqliteDriver();
    await seedLocal(driver);
    const secondProfile = targetProfile({
      profileId: '01900000-0000-7000-8000-0000000000bb',
      name: 'Second',
      createdAt: 2,
      updatedAt: 2,
    });
    const server = new FakeTransferServer([targetProfile(), secondProfile]);
    const fakeAuth = createFakeAuth({ token: 'token-1', accountId: 'acc1' });
    const service = createService({ driver, server, auth: fakeAuth.auth });
    try {
      service.start('app-start');
      await service.flush();
      const prompt = await waitFor(() => service.getLocalTransferPrompt());
      expect(prompt.profiles).toHaveLength(2);
      const result = await service.resolveLocalTransfer(
        '01900000-0000-7000-8000-0000000000bb',
      );
      expect(result).toMatchObject({ status: 'transferred', localDeleted: true });
      await waitFor(() =>
        rawCount(driver, 'omp-userdata-acc1', 'outbox') === 0
          ? true
          : undefined,
      );
      const previousStore = getHistoryBinding()?.store;
      expect(previousStore).toBeDefined();

      const outcome = await service.handleLogout();
      expect(outcome).toEqual({ state: 'cleared' });
      expect(driver.db('omp-userdata-acc1')).toBeUndefined();

      service.start('account-login');
      await service.flush();
      await waitFor(() => {
        const binding = getHistoryBinding();
        return binding !== null &&
          binding.store !== previousStore &&
          getHistoryMode() === 'account'
          ? binding
          : undefined;
      });
      expect(getHistoryMode()).toBe('account');
      expect(getHistoryBinding()?.profileId).toBe(
        '01900000-0000-7000-8000-0000000000bb',
      );
      expect(rawCount(driver, 'omp-userdata-acc1', 'profiles')).toBe(2);

      recordWatched({
        key: 'movie:779',
        kind: 'movie',
        id: 779,
        title: 'After empty logout',
        poster: null,
        year: '2022',
        rating: '7.4',
      });
      await flushHistory();
      await waitFor(() =>
        rawCount(driver, 'omp-userdata-acc1', 'history') >= 1
          ? true
          : undefined,
      );
      expect(getHistory().map((item) => item.key)).toContain('movie:779');
      const rows = driver
        .db('omp-userdata-acc1')
        ?.prepare('SELECT profile_id, data FROM history')
        .all() as Array<{ profile_id?: string; data?: string }> | undefined;
      const watchedRow = rows?.find(
        (row) =>
          (JSON.parse(row.data ?? '{}') as { tmdbId?: number }).tmdbId ===
          779,
      );
      expect(watchedRow?.profile_id).toBe(
        '01900000-0000-7000-8000-0000000000bb',
      );
    } finally {
      await service.dispose();
    }
  });

  it('restores saved account history on an offline cold launch before registration', async () => {
    const driver = createNodeSqliteDriver();
    await seedLocal(driver);
    const server = new FakeTransferServer([targetProfile()]);
    const firstAuth = createFakeAuth({
      token: 'token-1',
      accountId: 'acc1',
    });
    const first = createService({ driver, server, auth: firstAuth.auth });
    try {
      first.start('app-start');
      await first.flush();
      const prompt = await waitFor(() => first.getLocalTransferPrompt());
      const result = await first.resolveLocalTransfer(
        prompt.profiles[0]!.profileId,
      );
      expect(result).toMatchObject({ status: 'transferred', localDeleted: true });
    } finally {
      await first.dispose();
    }

    vi.resetModules();
    const freshHistory = await import('../history');
    const freshUserData = await import('./userData');
    server.registerDevice = async () => {
      throw new Error('offline');
    };
    const fakeAuth = createFakeAuth({ token: 'token-2', accountId: 'acc1' });
    const service = freshUserData.createMobileUserData(
      createServiceOptions({ driver, server, auth: fakeAuth.auth }),
    );
    try {
      const store = await service.getLocalHistoryStore();
      await freshHistory.initHistory({
        storage: createMemoryStorage(),
        store,
      });
      service.start('app-start');
      await service.flush();
      expect(service.getSyncError()).not.toBeNull();
      await waitFor(() =>
        freshHistory.getHistoryMode() === 'account' &&
        freshHistory.getHistory().length === 2
          ? true
          : undefined,
      );
      expect(freshHistory.getHistory().map((item) => item.key)).toEqual([
        'movie:550',
        'tv:1399',
      ]);
      expect(service.getLocalTransferPrompt()).toBeNull();

      freshHistory.recordWatched({
        key: 'movie:778',
        kind: 'movie',
        id: 778,
        title: 'Offline watch',
        poster: null,
        year: '2022',
        rating: '7.3',
      });
      await freshHistory.flushHistory();
      await waitFor(() =>
        rawCount(driver, 'omp-userdata-acc1', 'history') === 3 ? true : undefined,
      );
      expect(freshHistory.getHistoryMode()).toBe('account');
    } finally {
      await service.dispose();
    }
  });

  it('refreshes account history after a pull from another device', async () => {
    const driver = createNodeSqliteDriver();
    await seedLocal(driver);
    const server = new FakeTransferServer([targetProfile()]);
    const fakeAuth = createFakeAuth({ token: 'token-1', accountId: 'acc1' });
    const service = createService({ driver, server, auth: fakeAuth.auth });
    try {
      service.start('app-start');
      await service.flush();
      const prompt = await waitFor(() => service.getLocalTransferPrompt());
      const targetId = prompt.profiles[0]!.profileId;
      const result = await service.resolveLocalTransfer(targetId);
      expect(result.status).toBe('transferred');
      await waitFor(() =>
        rawCount(driver, 'omp-userdata-acc1', 'outbox') === 0 ? true : undefined,
      );

      server.addRemoteHistory(targetId, 777, 'Remote Film', 'remote-event-1');
      service.start('manual');
      await waitFor(() =>
        getHistory().some((item) => item.key === 'movie:777')
          ? true
          : undefined,
      );
      expect(getHistory().map((item) => item.key)).toContain('movie:777');
    } finally {
      await service.dispose();
    }
  });
});
