import { describe, expect, it } from 'vitest';
import {
  DiscoveryService,
  type DiscoveryProvider,
} from './service.js';
import type { DiscoveredInstance } from './candidates.js';
import type { CandidateProber, ProbedCandidate } from './probe.js';
import {
  TorrServerSourceStore,
  type SourcePersistence,
  type TorrServerSource,
} from './store.js';
import { TorrServerError } from '../errors.js';

class MemoryPersistence implements SourcePersistence {
  readonly #map = new Map<string, TorrServerSource>();
  async getAll(): Promise<TorrServerSource[]> {
    return [...this.#map.values()];
  }
  async put(record: TorrServerSource): Promise<void> {
    this.#map.set(record.sourceId, structuredClone(record));
  }
  async delete(sourceId: string): Promise<void> {
    this.#map.delete(sourceId);
  }
}

const secrets = {
  async put(): Promise<void> {},
  async get(): Promise<string | undefined> {
    return undefined;
  },
  async delete(): Promise<void> {},
};

function instance(
  over: Partial<DiscoveredInstance> & { host: string; port: number },
): DiscoveredInstance {
  return {
    instanceName: over.instanceName ?? 'TorrServer',
    host: over.host,
    port: over.port,
    https: over.https ?? false,
    txt: over.txt ?? {},
    source: over.source ?? 'mdns',
  };
}

interface Outcome {
  result: ProbedCandidate['result'];
  version?: string;
}

class FakeProber implements CandidateProber {
  readonly probed: DiscoveredInstance[] = [];
  constructor(
    private readonly outcomes: Record<string, Outcome | ProbedCandidate['result']> = {},
  ) {}
  async probe(instance_: DiscoveredInstance): Promise<ProbedCandidate> {
    this.probed.push(instance_);
    const key = `${instance_.host}:${instance_.port}`;
    const outcome = this.outcomes[key] ?? 'unreachable';
    const resolved: Outcome =
      typeof outcome === 'string' ? { result: outcome } : outcome;
    return {
      host: instance_.host,
      port: instance_.port,
      https: instance_.https,
      result: resolved.result,
      version: resolved.version,
    };
  }
}

class FakeProvider implements DiscoveryProvider {
  started = 0;
  stopped = 0;
  onFound?: (c: DiscoveredInstance) => void;
  constructor(
    private readonly behavior: 'ok' | 'throw' = 'ok',
  ) {}
  async start(onFound: (c: DiscoveredInstance) => void): Promise<void> {
    this.started += 1;
    if (this.behavior === 'throw') {
      throw new Error('mDNS permission denied on this platform');
    }
    this.onFound = onFound;
  }
  async stop(): Promise<void> {
    this.stopped += 1;
  }
}

function makeService(opts: {
  providers?: Array<DiscoveryProvider | null>;
  prober?: CandidateProber;
  now?: () => number;
  ttlMs?: number;
  includeLoopback?: boolean;
  loopbackPorts?: readonly number[];
  announcementWindowMs?: number;
  announcementPollMs?: number;
  sleep?: (ms: number) => Promise<void>;
} = {}) {
  const persistence = new MemoryPersistence();
  const store = new TorrServerSourceStore({ persistence, secrets, now: opts.now });
  const service = new DiscoveryService(opts.providers ?? [], opts.prober ?? new FakeProber(), store, {
    now: opts.now,
    ttlMs: opts.ttlMs,
    includeLoopback: opts.includeLoopback,
    loopbackPorts: opts.loopbackPorts,
    announcementWindowMs: opts.announcementWindowMs,
    announcementPollMs: opts.announcementPollMs,
    sleep: opts.sleep,
  });
  return { service, store, persistence };
}

function announce(
  provider: FakeProvider,
  over: Partial<DiscoveredInstance> & { host: string; port: number },
): void {
  provider.onFound?.(instance(over));
}

describe('DiscoveryService (brief interface)', () => {
  it('refresh() without providers returns [] and reports mdnsUnavailable=true', async () => {
    const { service } = makeService({
      providers: [],
      prober: new FakeProber({ '127.0.0.1:8090': 'unreachable' }),
    });
    expect(await service.refresh()).toEqual([]);
    expect(service.mdnsUnavailable).toBe(true);
  });

  it('null provider: refresh() does not crash, returns manual sources, mdnsUnavailable=true', async () => {
    const { service, store } = makeService({
      providers: [null],
      prober: new FakeProber({ '127.0.0.1:8090': 'unreachable' }),
    });
    await store.addManual({ baseUrl: 'https://tv.example:8090', instanceName: 'My TV' });
    const sources = await service.refresh();
    expect(sources.map((s) => s.instanceName)).toEqual(['My TV']);
    expect(service.mdnsUnavailable).toBe(true);
  });

  it('probes the loopback range FIRST (8090..8100) and does not duplicate it with mDNS', async () => {
    const provider = new FakeProvider();
    const prober = new FakeProber({ '127.0.0.1:8090': { result: 'ok', version: '3.20' } });
    const { service } = makeService({ providers: [provider], prober });
    await service.start();
    announce(provider, { host: '127.0.0.1', port: 8090, source: 'mdns' });
    const sources = await service.refresh();
    // The loopback range is probed first, 8090 before the rest...
    expect(prober.probed[0]?.host).toBe('127.0.0.1');
    expect(prober.probed[0]?.source).toBe('loopback');
    expect(prober.probed[0]?.port).toBe(8090);
    expect(new Set(prober.probed.map((i) => i.port))).toEqual(
      new Set([8090, 8091, 8092, 8093, 8094, 8095, 8096, 8097, 8098, 8099, 8100]),
    );
    // ...and the mDNS announcement for the same address is deduped away.
    expect(prober.probed.filter((i) => i.source === 'mdns')).toHaveLength(0);
    expect(sources).toHaveLength(1);
    expect(sources[0]?.discovery).toBe('loopback');
    expect(sources[0]?.kind).toBe('local');
  });

  it('honours an explicit loopbackPorts list (managed engine actual port)', async () => {
    const prober = new FakeProber({ '127.0.0.1:8123': { result: 'ok', version: '3.20' } });
    const { service } = makeService({ providers: [], prober, loopbackPorts: [8123] });
    const sources = await service.refresh();
    expect(prober.probed.map((i) => i.port)).toEqual([8123]);
    expect(sources).toHaveLength(1);
    expect(sources[0]?.baseUrl).toBe('http://127.0.0.1:8123');
    expect(sources[0]?.kind).toBe('local');
  });

  it('mDNS candidates on a non-8090 port are probed and stored as-is', async () => {
    const provider = new FakeProvider();
    const prober = new FakeProber({ '192.168.1.77:9123': { result: 'ok', version: '3.20' } });
    const { service } = makeService({ providers: [provider], prober });
    await service.start();
    announce(provider, { host: '192.168.1.77', port: 9123, instanceName: 'Odd Port' });
    const sources = await service.refresh();
    expect(
      prober.probed.some((i) => i.host === '192.168.1.77' && i.port === 9123),
    ).toBe(true);
    expect(sources.map((s) => s.baseUrl)).toContain('http://192.168.1.77:9123');
  });

  it('loopback port occupied by a non-TorrServer app -> candidate dropped', async () => {
    const prober = new FakeProber({ '127.0.0.1:8090': 'unreachable' });
    const { service } = makeService({ providers: [], prober });
    expect(await service.refresh()).toEqual([]);
  });

  it('announced candidates are probed and stored; unreachable ones are dropped', async () => {
    const provider = new FakeProvider();
    const prober = new FakeProber({
      '192.168.1.10:8090': { result: 'ok', version: '3.20' },
      '192.168.1.11:8090': 'auth_required',
      '192.168.1.12:8090': 'self_signed',
      '192.168.1.13:8090': 'unreachable',
    });
    const { service } = makeService({ providers: [provider], prober });
    await service.start();
    announce(provider, { host: '192.168.1.10', port: 8090, instanceName: 'A' });
    announce(provider, { host: '192.168.1.11', port: 8090, instanceName: 'B' });
    announce(provider, { host: '192.168.1.12', port: 8090, instanceName: 'C' });
    announce(provider, { host: '192.168.1.13', port: 8090, instanceName: 'D' });
    const sources = await service.refresh();
    expect(sources.map((s) => s.instanceName).sort()).toEqual(['A', 'B', 'C']);
    const byName = new Map(sources.map((s) => [s.instanceName, s]));
    expect(byName.get('A')?.version).toBe('3.20');
    expect(byName.get('B')?.discovery).toBe('mdns');
    expect(byName.get('C')?.discovery).toBe('mdns');
  });

  it('repeated announcements for the same (host, port) produce one source', async () => {
    const provider = new FakeProvider();
    const { service } = makeService({
      providers: [provider],
      prober: new FakeProber({ '192.168.1.77:8090': 'ok' }),
    });
    await service.start();
    announce(provider, { host: '192.168.1.77', port: 8090, instanceName: 'TV' });
    announce(provider, { host: '192.168.1.77', port: 8090, instanceName: 'TV' });
    await service.refresh();
    expect(service.list()).toHaveLength(1);
  });

  it('txt.version is used when the probe result carries no version', async () => {
    const provider = new FakeProvider();
    const { service } = makeService({
      providers: [provider],
      prober: new FakeProber({ '192.168.1.77:8090': { result: 'ok' } }),
    });
    await service.start();
    announce(provider, {
      host: '192.168.1.77',
      port: 8090,
      txt: { version: '3.20' },
    });
    const sources = await service.refresh();
    expect(sources[0]?.version).toBe('3.20');
  });

  it('https candidates honour txt.httpsPort', async () => {
    const provider = new FakeProvider();
    const prober = new FakeProber({ 'tv.example:8443': 'ok' });
    const { service } = makeService({ providers: [provider], prober });
    await service.start();
    announce(provider, {
      host: 'tv.example',
      port: 8090,
      https: true,
      txt: { httpsPort: '8443' },
    });
    const sources = await service.refresh();
    const tvProbe = prober.probed.find((i) => i.host === 'tv.example');
    expect(tvProbe?.port).toBe(8443);
    expect(sources[0]?.baseUrl).toBe('https://tv.example:8443');
  });

  it('invalid candidates (port 0) are skipped without crashing', async () => {
    const provider = new FakeProvider();
    const prober = new FakeProber();
    const { service } = makeService({ providers: [provider], prober });
    await service.start();
    announce(provider, { host: '192.168.1.77', port: 0 });
    expect(await service.refresh()).toEqual([]);
    expect(prober.probed.every((i) => i.port !== 0)).toBe(true);
  });

  it('stale discovered sources are pruned on refresh; manual sources never are', async () => {
    let clock = 1000;
    const { service, store } = makeService({
      providers: [],
      prober: new FakeProber({ '127.0.0.1:8090': 'unreachable' }),
      now: () => clock,
      ttlMs: 5000,
    });
    await store.upsertDiscovered({
      instanceName: 'Old TV',
      host: '192.168.1.77',
      port: 8090,
      https: false,
      discovery: 'mdns',
    });
    await store.addManual({ baseUrl: 'https://tv.example:8090', instanceName: 'My TV' });
    clock = 1000 + 5001; // beyond TTL
    const sources = await service.refresh();
    expect(sources.map((s) => s.instanceName)).toEqual(['My TV']);
  });

  it('provider start failure degrades gracefully: refresh still works, mdnsUnavailable=true', async () => {
    const provider = new FakeProvider('throw');
    const { service, store } = makeService({
      providers: [provider],
      prober: new FakeProber({ '127.0.0.1:8090': 'unreachable' }),
    });
    await store.addManual({ baseUrl: 'http://192.168.1.50:8090', instanceName: 'Manual' });
    await service.start();
    const sources = await service.refresh();
    expect(sources.map((s) => s.instanceName)).toEqual(['Manual']);
    expect(service.mdnsUnavailable).toBe(true);
  });

  it('start() is idempotent; stop() stops providers once and is idempotent', async () => {
    const provider = new FakeProvider();
    const { service } = makeService({ providers: [provider] });
    await service.start();
    await service.start();
    expect(provider.started).toBe(1);
    await service.stop();
    await service.stop();
    expect(provider.stopped).toBe(1);
    expect(service.mdnsUnavailable).toBe(true); // nothing running anymore
  });

  it('refresh() before start() works on the store alone', async () => {
    const { service } = makeService({
      providers: [],
      prober: new FakeProber({ '127.0.0.1:8090': 'unreachable' }),
    });
    expect(await service.refresh()).toEqual([]);
    expect(service.mdnsUnavailable).toBe(true);
  });

  it('list() returns sorted copies; manual sources sort last', async () => {
    const { service, store } = makeService({
      providers: [],
      prober: new FakeProber({ '127.0.0.1:8090': 'unreachable' }),
    });
    await store.addManual({ baseUrl: 'https://tv.example:8090', instanceName: 'TV' });
    await store.upsertDiscovered({
      instanceName: 'LAN',
      host: '192.168.1.77',
      port: 8090,
      https: false,
      discovery: 'mdns',
    });
    await service.refresh();
    const list = service.list();
    expect(list.map((s) => s.instanceName)).toEqual(['LAN', 'TV']);
    list[0]!.instanceName = 'hacked';
    expect(service.list()[0]?.instanceName).toBe('LAN');
  });

  it('constructor rejects a missing/invalid prober or non-array providers', () => {
    const { store } = makeService({});
    expect(
      () => new DiscoveryService([], undefined as unknown as CandidateProber, store),
    ).toThrow(TorrServerError);
    expect(
      () =>
        new DiscoveryService(
          undefined as unknown as Array<DiscoveryProvider | null>,
          new FakeProber(),
          store,
        ),
    ).toThrow(TorrServerError);
  });

  it('windowed refresh() polls until the window elapses and stops providers at the end (F3/F13)', async () => {
    let clock = 1000;
    const sleeps: number[] = [];
    const provider = new FakeProvider();
    const prober = new FakeProber({ '192.168.1.77:8090': { result: 'ok', version: '3.20' } });
    const { service } = makeService({
      providers: [provider],
      prober,
      now: () => clock,
      announcementWindowMs: 1000,
      announcementPollMs: 250,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
        // A late announcement arriving mid-window (after the first drain).
        if (sleeps.length === 1) {
          announce(provider, { host: '192.168.1.77', port: 8090, instanceName: 'TV' });
        }
      },
    });
    await service.start();
    const sources = await service.refresh();
    // Polls every announcementPollMs until now() >= endsAt (1000ms window /
    // 250ms poll = 4 sleeps, each clamped to the window tail).
    expect(sleeps).toEqual([250, 250, 250, 250]);
    // The mid-window announcement IS picked up by a later poll.
    expect(sources.map((s) => s.instanceName)).toEqual(['TV']);
    expect(sources[0]?.version).toBe('3.20');
    // finally: providers are stopped when the window ends (no dangling browse).
    expect(provider.stopped).toBe(1);
  });

  it('window <= 0 keeps the legacy single-drain refresh (providers untouched)', async () => {
    const provider = new FakeProvider();
    const prober = new FakeProber({ '192.168.1.77:8090': 'ok' });
    const { service } = makeService({
      providers: [provider],
      prober,
      announcementWindowMs: 0,
    });
    await service.start();
    announce(provider, { host: '192.168.1.77', port: 8090, instanceName: 'TV' });
    const sources = await service.refresh();
    expect(sources.map((s) => s.instanceName)).toEqual(['TV']);
    // Legacy path: no windowed stop - providers keep browsing (TV/web parity).
    expect(provider.stopped).toBe(0);
  });
});
