import { describe, expect, it } from 'vitest';
import type { Logger } from '@omp/diagnostics';
import {
  TorrServerSourceStore,
  type SecretStore,
  type SourceCandidateInput,
  type SourcePersistence,
  type TorrServerSource,
} from './store.js';
import { isStaleSource, pruneStaleSources } from './candidates.js';
import { TorrServerError } from '../errors.js';

const PASSWORD = 'dummy-test-password';

/** Persistence fake that records every written record verbatim. */
class RecordingPersistence implements SourcePersistence {
  readonly writes: TorrServerSource[] = [];
  readonly #map = new Map<string, TorrServerSource>();

  async getAll(): Promise<TorrServerSource[]> {
    return [...this.#map.values()];
  }
  async put(record: TorrServerSource): Promise<void> {
    this.writes.push(structuredClone(record));
    this.#map.set(record.sourceId, structuredClone(record));
  }
  async delete(sourceId: string): Promise<void> {
    this.#map.delete(sourceId);
  }
}

/** SecretStore fake that records puts/deletes. */
class RecordingSecrets implements SecretStore {
  readonly puts: Array<{ ref: string; secret: string }> = [];
  readonly deletes: string[] = [];
  readonly #map = new Map<string, string>();

  async put(ref: string, secret: string): Promise<void> {
    this.puts.push({ ref, secret });
    this.#map.set(ref, secret);
  }
  async get(ref: string): Promise<string | undefined> {
    return this.#map.get(ref);
  }
  async delete(ref: string): Promise<void> {
    this.deletes.push(ref);
    this.#map.delete(ref);
  }
}

/** Logger fake that records everything the store emits. */
class RecordingLogger implements Logger {
  readonly lines: string[] = [];
  debug(scope: string, message: string, context?: Record<string, unknown>): void {
    this.lines.push(JSON.stringify({ level: 'debug', scope, message, context }));
  }
  info(scope: string, message: string, context?: Record<string, unknown>): void {
    this.lines.push(JSON.stringify({ level: 'info', scope, message, context }));
  }
  warn(scope: string, message: string, context?: Record<string, unknown>): void {
    this.lines.push(JSON.stringify({ level: 'warn', scope, message, context }));
  }
  error(
    scope: string,
    message: string,
    error?: { code: string; message: string },
    context?: Record<string, unknown>,
  ): void {
    this.lines.push(JSON.stringify({ level: 'error', scope, message, error, context }));
  }
}

function makeStore(opts: { now?: () => number } = {}) {
  const persistence = new RecordingPersistence();
  const secrets = new RecordingSecrets();
  const logger = new RecordingLogger();
  let clock = 1000;
  let idCounter = 0;
  const store = new TorrServerSourceStore({
    persistence,
    secrets,
    logger,
    now: opts.now ?? (() => clock),
    newSourceId: () => `src-${(idCounter += 1)}`,
  });
  return { store, persistence, secrets, logger, advance: (ms: number) => (clock += ms) };
}

function discovered(
  over: Partial<SourceCandidateInput> & { host: string; port: number },
): SourceCandidateInput {
  return {
    instanceName: over.instanceName ?? 'TorrServer',
    host: over.host,
    port: over.port,
    https: over.https ?? false,
    version: over.version,
    discovery: over.discovery ?? 'mdns',
  };
}

describe('addManual', () => {
  it('normalizes the URL and derives kind=lan for a LAN host', async () => {
    const { store } = makeStore();
    const source = await store.addManual({
      baseUrl: 'http://192.168.1.50:8090/',
      instanceName: 'Living Room',
    });
    expect(source.baseUrl).toBe('http://192.168.1.50:8090');
    expect(source.kind).toBe('lan');
    expect(source.discovery).toBe('manual');
    expect(source.instanceName).toBe('Living Room');
    expect(source.lastSeenAt).toBe(1000);
    expect(source.sourceId).toBe('src-1');
  });

  it('derives kind=local for loopback', async () => {
    const { store } = makeStore();
    const source = await store.addManual({ baseUrl: 'http://127.0.0.1:8090' });
    expect(source.kind).toBe('local');
  });

  it('applies the default port 8090 to a bare host', async () => {
    const { store } = makeStore();
    const source = await store.addManual({ baseUrl: 'http://192.168.1.50' });
    expect(source.baseUrl).toBe('http://192.168.1.50:8090');
  });

  it('stores the password in the SecretStore, never in the record', async () => {
    const { store, persistence, secrets } = makeStore();
    const source = await store.addManual({
      baseUrl: 'https://192.168.1.50:8090',
      basicUser: 'andy',
      password: PASSWORD,
    });
    // Per plan (torrserverSources record): basicUser + secretRef are stored,
    // the password itself only in the SecretStore.
    expect(source.basicUser).toBe('andy');
    expect(source.secretRef).toBeDefined();
    // The secret went to the SecretStore under the ref...
    expect(secrets.puts).toHaveLength(1);
    expect(secrets.puts[0]?.ref).toBe(source.secretRef);
    expect(secrets.puts[0]?.secret).toBe(PASSWORD);
    // ...and nowhere in any persisted record.
    const persisted = JSON.stringify(persistence.writes);
    expect(persisted).not.toContain(PASSWORD);
    expect(Object.keys(persistence.writes[0] ?? {})).not.toContain('password');
  });

  it('never logs the password', async () => {
    const { store, logger } = makeStore();
    await store.addManual({
      baseUrl: 'https://192.168.1.50:8090',
      basicUser: 'andy',
      password: PASSWORD,
    });
    expect(logger.lines.length).toBeGreaterThan(0);
    expect(logger.lines.join('\n')).not.toContain(PASSWORD);
  });

  it('rejects storing credentials for plaintext http on a non-loopback host', async () => {
    const { store, secrets } = makeStore();
    await expect(
      store.addManual({
        baseUrl: 'http://192.168.1.50:8090',
        basicUser: 'andy',
        password: PASSWORD,
      }),
    ).rejects.toThrow(TorrServerError);
    expect(secrets.puts).toHaveLength(0);
  });

  it('allows credentials on loopback http and on https', async () => {
    const { store } = makeStore();
    const loop = await store.addManual({
      baseUrl: 'http://127.0.0.1:8090',
      basicUser: 'u',
      password: PASSWORD,
    });
    const tls = await store.addManual({
      baseUrl: 'https://tv.example:8091',
      basicUser: 'u',
      password: PASSWORD,
    });
    expect(loop.secretRef).toBeDefined();
    expect(tls.secretRef).toBeDefined();
  });

  it('password without basicUser -> BAD_REQUEST', async () => {
    const { store } = makeStore();
    await expect(
      store.addManual({ baseUrl: 'https://192.168.1.50:8090', password: PASSWORD }),
    ).rejects.toThrow(TorrServerError);
  });

  it('invalid URL (file:) throws and stores nothing', async () => {
    const { store, persistence } = makeStore();
    await expect(store.addManual({ baseUrl: 'file:///etc/passwd' })).rejects.toThrow(
      TorrServerError,
    );
    expect(persistence.writes).toHaveLength(0);
  });

  it('without credentials there is no secretRef', async () => {
    const { store, secrets } = makeStore();
    const source = await store.addManual({ baseUrl: 'http://192.168.1.50:8090' });
    expect(source.secretRef).toBeUndefined();
    expect(secrets.puts).toHaveLength(0);
  });

  it('re-adding the same manual address is idempotent (touch + lastSeenAt)', async () => {
    const { store, advance } = makeStore();
    const first = await store.addManual({ baseUrl: 'http://192.168.1.50:8090' });
    advance(5000);
    const second = await store.addManual({ baseUrl: 'http://192.168.1.50:8090/' });
    expect(second.sourceId).toBe(first.sourceId);
    expect(second.lastSeenAt).toBe(6000);
    expect(await store.list()).toHaveLength(1);
  });

  it('re-adding with new credentials replaces them and deletes the old secret', async () => {
    const { store, secrets, persistence } = makeStore();
    const first = await store.addManual({
      baseUrl: 'https://192.168.1.50:8090',
      basicUser: 'old',
      password: 'old-password',
    });
    const firstRef = first.secretRef as string;
    await store.addManual({
      baseUrl: 'https://192.168.1.50:8090',
      basicUser: 'new',
      password: 'new-password',
    });
    expect(secrets.deletes).toContain(firstRef);
    const records = await store.list();
    expect(records).toHaveLength(1);
    expect(records[0]?.secretRef).not.toBe(firstRef);
    expect(JSON.stringify(persistence.writes)).not.toContain('old-password');
    expect(JSON.stringify(persistence.writes)).not.toContain('new-password');
  });
});

describe('upsertDiscovered', () => {
  it('creates an mdns source (kind=lan) with version and lastSeenAt', async () => {
    const { store } = makeStore();
    const source = await store.upsertDiscovered(
      discovered({ host: '192.168.1.77', port: 8090, version: '3.20' }),
    );
    expect(source.discovery).toBe('mdns');
    expect(source.kind).toBe('lan');
    expect(source.version).toBe('3.20');
    expect(source.lastSeenAt).toBe(1000);
    expect(source.baseUrl).toBe('http://192.168.1.77:8090');
  });

  it('creates a loopback source with kind=local', async () => {
    const { store } = makeStore();
    const source = await store.upsertDiscovered(
      discovered({ host: '127.0.0.1', port: 8090, discovery: 'loopback' }),
    );
    expect(source.kind).toBe('local');
    expect(source.discovery).toBe('loopback');
  });

  it('deduplicates by (host, port) and refreshes lastSeenAt + version', async () => {
    const { store, advance } = makeStore();
    await store.upsertDiscovered(discovered({ host: '192.168.1.77', port: 8090, version: '1' }));
    advance(3000);
    const again = await store.upsertDiscovered(
      discovered({ host: '192.168.1.77', port: 8090, instanceName: 'Other', version: '2' }),
    );
    const list = await store.list();
    expect(list).toHaveLength(1);
    expect(again.lastSeenAt).toBe(4000);
    expect(again.version).toBe('2');
  });

  it('a manual source is NOT overwritten by an mdns candidate at the same address', async () => {
    const { store, advance, secrets } = makeStore();
    const manual = await store.addManual({
      baseUrl: 'https://192.168.1.50:8090',
      instanceName: 'My TV',
      basicUser: 'andy',
      password: PASSWORD,
      label: ' downstairs ',
    });
    advance(2000);
    const merged = await store.upsertDiscovered(
      discovered({
        host: '192.168.1.50',
        port: 8090,
        https: true,
        instanceName: 'TorrServer (auto)',
        version: '9.9',
      }),
    );
    expect(merged.sourceId).toBe(manual.sourceId);
    expect(merged.discovery).toBe('manual'); // untouched
    expect(merged.kind).toBe(manual.kind);
    expect(merged.secretRef).toBe(manual.secretRef); // credentials untouched
    expect(secrets.puts).toHaveLength(1); // no new secret written
    expect(merged.instanceName).toBe('My TV'); // manual name preserved
    expect(merged.label).toBe(' downstairs '); // manual label preserved
    expect(merged.lastSeenAt).toBe(3000); // ...but freshness is updated
    expect(merged.version).toBe('9.9');
  });

  it('an existing discovered source keeps its discovery kind on re-discovery', async () => {
    const { store } = makeStore();
    await store.upsertDiscovered(discovered({ host: '192.168.1.77', port: 8090 }));
    const again = await store.upsertDiscovered(
      discovered({ host: '192.168.1.77', port: 8090, discovery: 'loopback' }),
    );
    expect(again.discovery).toBe('mdns'); // first writer wins; ordering is task 1.5
  });

  it('deduplicates IPv6 hosts with and without brackets', async () => {
    const { store } = makeStore();
    const manual = await store.addManual({ baseUrl: 'http://[::1]:8090' });
    const again = await store.upsertDiscovered(
      discovered({ host: '::1', port: 8090, discovery: 'loopback' }),
    );
    expect(again.sourceId).toBe(manual.sourceId);
    expect(await store.list()).toHaveLength(1);
  });

  it('https candidates normalize to https base URLs', async () => {
    const { store } = makeStore();
    const source = await store.upsertDiscovered(
      discovered({ host: 'tv.example', port: 8091, https: true }),
    );
    expect(source.baseUrl).toBe('https://tv.example:8091');
  });
});

describe('renameSource', () => {
  it('renames instanceName and touches lastSeenAt, preserving other fields', async () => {
    const { store, advance, persistence } = makeStore();
    const source = await store.addManual({
      baseUrl: 'https://192.168.1.50:8090',
      instanceName: 'Old Name',
      version: '3.20',
      basicUser: 'andy',
      password: PASSWORD,
    });
    advance(5000);
    const renamed = await store.renameSource(source.sourceId, {
      instanceName: 'New Name',
    });
    expect(renamed.sourceId).toBe(source.sourceId);
    expect(renamed.instanceName).toBe('New Name');
    expect(renamed.baseUrl).toBe('https://192.168.1.50:8090');
    expect(renamed.version).toBe('3.20');
    expect(renamed.secretRef).toBe(source.secretRef); // credentials untouched
    expect(renamed.lastSeenAt).toBe(6000); // touched like every mutation
    expect(persistence.writes).toHaveLength(2); // add + edit persisted
    const stored = await store.get(source.sourceId);
    expect(stored?.instanceName).toBe('New Name');
  });

  it('validates and normalizes baseUrl (trailing slash + default port)', async () => {
    const { store } = makeStore();
    const source = await store.addManual({ baseUrl: 'http://192.168.1.50:8090' });
    const renamed = await store.renameSource(source.sourceId, {
      baseUrl: 'http://192.168.1.77:8090/',
    });
    expect(renamed.baseUrl).toBe('http://192.168.1.77:8090');
    const bare = await store.renameSource(source.sourceId, {
      baseUrl: 'http://tv.example',
    });
    expect(bare.baseUrl).toBe('http://tv.example:8090'); // default port applied
  });

  it('invalid baseUrl throws TorrServerError and persists nothing', async () => {
    const { store, persistence } = makeStore();
    const source = await store.addManual({ baseUrl: 'http://192.168.1.50:8090' });
    await expect(
      store.renameSource(source.sourceId, { baseUrl: 'file:///etc/passwd' }),
    ).rejects.toThrow(TorrServerError);
    expect(persistence.writes).toHaveLength(1); // only the add
    const stored = await store.get(source.sourceId);
    expect(stored?.baseUrl).toBe('http://192.168.1.50:8090');
  });

  it('repointing onto another source\'s address is BAD_REQUEST and persists nothing', async () => {
    const { store, persistence } = makeStore();
    const first = await store.addManual({ baseUrl: 'http://192.168.1.50:8090' });
    await store.addManual({ baseUrl: 'http://192.168.1.77:8090' });
    const error: unknown = await store
      .renameSource(first.sourceId, { baseUrl: 'http://192.168.1.77:8090/' })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TorrServerError);
    expect((error as TorrServerError).code).toBe('BAD_REQUEST');
    expect(persistence.writes).toHaveLength(2); // both adds, no edit
    const stored = await store.get(first.sourceId);
    expect(stored?.baseUrl).toBe('http://192.168.1.50:8090'); // untouched
  });

  it('collision check is host-case-insensitive (same dedup key)', async () => {
    const { store } = makeStore();
    const first = await store.addManual({ baseUrl: 'http://192.168.1.50:8090' });
    await store.addManual({ baseUrl: 'http://tv.example:8090' });
    await expect(
      store.renameSource(first.sourceId, { baseUrl: 'http://TV.EXAMPLE:8090' }),
    ).rejects.toThrow(TorrServerError);
    expect(await store.list()).toHaveLength(2);
  });

  it('renaming to the source\'s OWN address is allowed (no-op touch)', async () => {
    const { store, advance, persistence } = makeStore();
    const source = await store.addManual({ baseUrl: 'http://192.168.1.50:8090' });
    advance(1000);
    const touched = await store.renameSource(source.sourceId, {
      baseUrl: 'http://192.168.1.50:8090/',
    });
    expect(touched.sourceId).toBe(source.sourceId);
    expect(touched.baseUrl).toBe('http://192.168.1.50:8090');
    expect(touched.lastSeenAt).toBe(2000); // touched like every mutation
    expect(persistence.writes).toHaveLength(2);
  });

  it('same host with a different port is a different address (allowed)', async () => {
    const { store } = makeStore();
    const first = await store.addManual({ baseUrl: 'http://192.168.1.50:8090' });
    await store.addManual({ baseUrl: 'http://192.168.1.50:8091' });
    const moved = await store.renameSource(first.sourceId, {
      baseUrl: 'http://192.168.1.50:9090',
    });
    expect(moved.baseUrl).toBe('http://192.168.1.50:9090');
  });

  it('unknown sourceId throws TorrServerError BAD_REQUEST', async () => {
    const { store, persistence } = makeStore();
    const error: unknown = await store
      .renameSource('does-not-exist', { instanceName: 'x' })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TorrServerError);
    expect((error as TorrServerError).code).toBe('BAD_REQUEST');
    expect(persistence.writes).toHaveLength(0);
  });

  it('updates name and URL together in one write', async () => {
    const { store, persistence } = makeStore();
    const source = await store.addManual({
      baseUrl: 'http://192.168.1.50:8090',
      instanceName: 'A',
    });
    const renamed = await store.renameSource(source.sourceId, {
      instanceName: 'B',
      baseUrl: 'https://tv.example:8091',
    });
    expect(renamed.instanceName).toBe('B');
    expect(renamed.baseUrl).toBe('https://tv.example:8091');
    expect(persistence.writes).toHaveLength(2);
  });

  it('empty input only touches the record', async () => {
    const { store, advance } = makeStore();
    const source = await store.addManual({ baseUrl: 'http://192.168.1.50:8090' });
    advance(1000);
    const touched = await store.renameSource(source.sourceId, {});
    expect(touched.instanceName).toBe(source.instanceName);
    expect(touched.baseUrl).toBe(source.baseUrl);
    expect(touched.lastSeenAt).toBe(2000);
  });

  it('returns a clone that cannot mutate the store', async () => {
    const { store } = makeStore();
    const source = await store.addManual({
      baseUrl: 'http://192.168.1.50:8090',
      instanceName: 'A',
    });
    const renamed = await store.renameSource(source.sourceId, {
      instanceName: 'B',
    });
    renamed.instanceName = 'hacked';
    const fresh = await store.get(source.sourceId);
    expect(fresh?.instanceName).toBe('B');
  });

  // Greptile/CodeRabbit PR #86: an explicitly edited DISCOVERED source must
  // survive discovery TTL pruning — probes report reachability without
  // refreshing lastSeenAt, so a stale `discovery: 'mdns'` would let the next
  // refresh delete the edited record (and its credentials).
  it('an address edit promotes a discovered source to manual (survives TTL pruning)', async () => {
    const { store, advance } = makeStore();
    const discoveredSource = await store.upsertDiscovered(
      discovered({ host: '192.168.1.77', port: 8090 }),
    );
    expect(discoveredSource.discovery).toBe('mdns');
    // User repoints it at an address that never announces itself.
    const edited = await store.renameSource(discoveredSource.sourceId, {
      baseUrl: 'http://192.168.1.99:8090',
    });
    expect(edited.discovery).toBe('manual');
    // Advance past the discovery TTL: the edited record is NEVER stale
    // (manual configuration), unlike its old mdns self.
    advance(24 * 60 * 60 * 1000 + 1);
    const now = 1000 + 24 * 60 * 60 * 1000 + 1;
    const all = await store.list();
    expect(isStaleSource(all[0]!, now)).toBe(false);
    expect(pruneStaleSources(all, now)).toHaveLength(1);
    expect(all[0]?.baseUrl).toBe('http://192.168.1.99:8090');
  });

  // CodeRabbit PR #86: an address edit crossing the loopback boundary must
  // recompute the derived kind — a source repointed from loopback to LAN (or
  // back) must not carry the stale local/LAN classification.
  it('an address edit across the loopback boundary recomputes the derived kind', async () => {
    const { store } = makeStore();
    const localSource = await store.upsertDiscovered(
      discovered({ host: '127.0.0.1', port: 8090, discovery: 'loopback' }),
    );
    expect(localSource.kind).toBe('local');
    const toLan = await store.renameSource(localSource.sourceId, {
      baseUrl: 'http://192.168.1.99:8090',
    });
    expect(toLan.kind).toBe('lan');
    expect(toLan.discovery).toBe('manual');
    const backToLocal = await store.renameSource(localSource.sourceId, {
      baseUrl: 'http://127.0.0.1:8090',
    });
    expect(backToLocal.kind).toBe('local');
  });

  it('an address edit preserves an explicit cloud kind', async () => {
    const { store } = makeStore();
    const cloud = await store.addManual({
      baseUrl: 'http://192.168.1.50:8090',
      kind: 'cloud',
    });
    const moved = await store.renameSource(cloud.sourceId, {
      baseUrl: 'http://127.0.0.1:8090',
    });
    expect(moved.kind).toBe('cloud');
    expect(moved.discovery).toBe('manual');
  });

  it('a same-address edit keeps the discovery kind (still announced)', async () => {
    const { store } = makeStore();
    const source = await store.upsertDiscovered(
      discovered({ host: '192.168.1.77', port: 8090 }),
    );
    const touched = await store.renameSource(source.sourceId, {
      baseUrl: 'http://192.168.1.77:8090/',
    });
    expect(touched.discovery).toBe('mdns');
  });

  // Greptile PR #86: the old secret is deliberately NOT deleted on an origin
  // change — a silently failed record write (mobile persistence resolves even
  // when the storage write fails: sync StorageLike over fire-and-forget disk
  // writes, apps/mobile/src/data/app-storage.ts) must never erase the
  // credential of the still-saved old record. The orphaned entry is inert:
  // unreferenced by any record, unreachable via getCredentials.
  it('an origin change clears credentials and fingerprint, keeping the old secret', async () => {
    const { store, secrets } = makeStore();
    const source = await store.addManual({
      baseUrl: 'https://tv.example:8091',
      basicUser: 'andy',
      password: PASSWORD,
      tlsFingerprint: 'AA:BB',
    });
    const oldRef = source.secretRef as string;
    const renamed = await store.renameSource(source.sourceId, {
      baseUrl: 'https://other.example:8091',
    });
    expect(renamed.basicUser).toBeUndefined();
    expect(renamed.secretRef).toBeUndefined();
    expect(renamed.tlsFingerprint).toBeUndefined();
    expect(renamed.discovery).toBe('manual'); // already manual
    expect(secrets.deletes).not.toContain(oldRef);
    expect(await secrets.get(oldRef)).toBe(PASSWORD);
  });

  // Regression (Greptile PR #86): a persistence that DOES reject the edit
  // write leaves everything untouched — no secret deleted, the old record
  // keeps its origin, credentials and secretRef (credential intact).
  it('a failing persistence write rejects and deletes no secret', async () => {
    const { store, secrets } = makeStore();
    const source = await store.addManual({
      baseUrl: 'https://tv.example:8091',
      basicUser: 'andy',
      password: PASSWORD,
    });
    const oldRef = source.secretRef as string;
    const strictStore = new TorrServerSourceStore({
      persistence: {
        getAll: () => Promise.resolve([source]),
        put: () => Promise.reject(new Error('storage write failed')),
        delete: () => Promise.reject(new Error('storage write failed')),
      },
      secrets,
    });
    await expect(
      strictStore.renameSource(source.sourceId, {
        baseUrl: 'https://other.example:8091',
      }),
    ).rejects.toThrow('storage write failed');
    expect(secrets.deletes).toHaveLength(0);
    expect(await secrets.get(oldRef)).toBe(PASSWORD);
    // Assert against the store the operation ran on: strictStore's persistence
    // returns [source], so a regression that mutated the record before put
    // rejected would show up here (reading `store` would not — CodeRabbit PR #86).
    const stored = await strictStore.get(source.sourceId);
    expect(stored?.baseUrl).toBe('https://tv.example:8091');
    expect(stored?.basicUser).toBe('andy');
    expect(stored?.secretRef).toBe(oldRef);
  });

  it('a same-origin edit preserves credentials', async () => {
    const { store, secrets } = makeStore();
    const source = await store.addManual({
      baseUrl: 'https://tv.example:8091',
      basicUser: 'andy',
      password: PASSWORD,
    });
    const renamed = await store.renameSource(source.sourceId, {
      // Same origin (scheme+host+port), only normalized differently.
      baseUrl: 'https://TV.EXAMPLE:8091/',
    });
    expect(renamed.basicUser).toBe('andy');
    expect(renamed.secretRef).toBe(source.secretRef);
    expect(secrets.deletes).toHaveLength(0);
  });
});

describe('remove', () => {
  it('deletes the record and the secret', async () => {
    const { store, secrets } = makeStore();
    const source = await store.addManual({
      baseUrl: 'https://192.168.1.50:8090',
      basicUser: 'andy',
      password: PASSWORD,
    });
    await store.remove(source.sourceId);
    expect(await store.list()).toHaveLength(0);
    expect(secrets.deletes).toContain(source.secretRef);
    expect(await secrets.get(source.secretRef as string)).toBeUndefined();
  });

  it('is a no-op for an unknown sourceId', async () => {
    const { store, secrets } = makeStore();
    await expect(store.remove('does-not-exist')).resolves.toBeUndefined();
    expect(secrets.deletes).toHaveLength(0);
  });
});

describe('getCredentials', () => {
  it('returns user+password from the SecretStore without logging them', async () => {
    const { store, logger } = makeStore();
    const source = await store.addManual({
      baseUrl: 'https://192.168.1.50:8090',
      basicUser: 'andy',
      password: PASSWORD,
    });
    const creds = await store.getCredentials(source.sourceId);
    expect(creds).toEqual({ user: 'andy', password: PASSWORD });
    expect(logger.lines.join('\n')).not.toContain(PASSWORD);
  });

  it('returns undefined for a source without credentials', async () => {
    const { store } = makeStore();
    const source = await store.addManual({ baseUrl: 'http://192.168.1.50:8090' });
    expect(await store.getCredentials(source.sourceId)).toBeUndefined();
  });

  it('returns undefined for an unknown sourceId', async () => {
    const { store } = makeStore();
    expect(await store.getCredentials('nope')).toBeUndefined();
  });
});

describe('list', () => {
  it('returns copies that cannot mutate the store', async () => {
    const { store } = makeStore();
    await store.addManual({ baseUrl: 'http://192.168.1.50:8090', instanceName: 'A' });
    const list = await store.list();
    list[0]!.instanceName = 'hacked';
    const fresh = await store.list();
    expect(fresh[0]?.instanceName).toBe('A');
  });
});