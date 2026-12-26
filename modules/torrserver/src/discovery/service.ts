import { NOOP_LOGGER, type Logger } from '@omp/diagnostics';
import { TorrServerError } from '../errors.js';
import {
  DEFAULT_DISCOVERY_TTL_MS,
  DEFAULT_LOOPBACK_PROBE_PORTS,
  dedupeInstances,
  instanceAddressKey,
  isStaleSource,
  LOOPBACK_PROBE_HOST,
  sortSources,
  type DiscoveredInstance,
} from './candidates.js';
import { DEFAULT_PROBE_CONCURRENCY, probeAll, type CandidateProber } from './probe.js';
import { cloneSource, type TorrServerSource, type TorrServerSourceStore } from './store.js';

/**
 * Discovery orchestration (plan task 1.5).
 *
 * Flow: platform providers (mDNS / native DNSSD bridges) stream
 * `DiscoveredInstance` announcements into a buffer; `refresh()` drains the
 * buffer, prepends the loopback candidates (127.0.0.1 across the
 * 8090..8100 range is probed FIRST — TorrServer's port is user-configurable,
 * so the local instance may run on any of them), deduplicates by
 * (host, port), probes every candidate unauthenticated, stores successful
 * probes, prunes stale non-manual sources (TTL) and returns the sorted
 * source list. mDNS announcements carry the real port (SRV record), so LAN
 * instances on arbitrary ports are handled without assumptions.
 *
 * Security rules (TorrServer Integration spec):
 * - discovered instances are NEVER connected to automatically;
 * - no credentials are sent by discovery (probing is unauthenticated);
 * - credentials are only attached later, when the user explicitly selects a
 *   source and the client layer loads them via TorrServerSourceStore.
 *
 * Platform note: providers are platform implementations (`apps/*`). When
 * discovery is unavailable on a platform (e.g. Tizen/webOS without an mDNS
 * bridge), pass `[null]` — refresh() keeps working and reports
 * `mdnsUnavailable = true` so the UI can offer QR/cloud/manual entry.
 */

/** Platform discovery provider (mDNS, NsdManager bridge, DNSSD/SSDP bridge). */
export interface DiscoveryProvider {
  start(onFound: (c: DiscoveredInstance) => void): Promise<void>;
  stop(): Promise<void>;
}

export interface DiscoveryServiceOptions {
  logger?: Logger;
  /** Epoch-ms clock; injectable for deterministic tests. */
  now?: () => number;
  /** TTL for non-manual sources; default 24h. */
  ttlMs?: number;
  /** Probe 127.0.0.1 across the loopback range on every refresh; default true. */
  includeLoopback?: boolean;
  /**
   * Explicit loopback ports to probe (overrides the default 8090..8100
   * range). Apps pass the managed engine's actual port here once task 1.6's
   * LocalEngine records it in its state file. An empty array disables
   * loopback probing (equivalent to includeLoopback: false).
   */
  loopbackPorts?: readonly number[];
  /** Max parallel probes; default 8. */
  probeConcurrency?: number;
  /**
   * Announcement window in ms (Greptile PR #85 F3/F13): when > 0, refresh()
   * restarts the providers, polls the announcement buffer every
   * `announcementPollMs` until the window elapses, and stops the providers
   * when the window ends (bounded search, ADR-018). Default 0 keeps the
   * legacy immediate-drain behaviour for TV/web (refresh() never touches the
   * provider lifecycle in that mode).
   */
  announcementWindowMs?: number;
  /** Poll interval inside the announcement window; default 250 ms. */
  announcementPollMs?: number;
  /** Sleep helper; injectable for deterministic tests (default setTimeout). */
  sleep?: (ms: number) => Promise<void>;
}

type ProviderState = 'idle' | 'started' | 'failed';

const SCOPE = 'torrserver.discovery';

const SOURCE_RANK: Record<DiscoveredInstance['source'], number> = {
  loopback: 0,
  mdns: 1,
  probe: 2,
  manual: 3,
};

function isValidCandidate(candidate: DiscoveredInstance): boolean {
  if (typeof candidate.host !== 'string' || candidate.host.trim() === '') {
    return false;
  }
  return Number.isInteger(candidate.port) && candidate.port >= 1 && candidate.port <= 65535;
}

/** Applies txt.httpsPort for https candidates (TorrServer may serve TLS elsewhere). */
function effectivePort(candidate: DiscoveredInstance): number {
  if (candidate.https && candidate.txt.httpsPort !== undefined) {
    const port = Number(candidate.txt.httpsPort);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) {
      return port;
    }
  }
  return candidate.port;
}

export class DiscoveryService {
  readonly #providers: ReadonlyArray<DiscoveryProvider | null | undefined>;
  readonly #prober: CandidateProber;
  readonly #store: TorrServerSourceStore;
  readonly #logger: Logger;
  readonly #now: () => number;
  readonly #ttlMs: number;
  readonly #includeLoopback: boolean;
  readonly #loopbackPorts: readonly number[];
  readonly #probeConcurrency: number;
  readonly #windowMs: number;
  readonly #pollMs: number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #states: ProviderState[];
  /** Pending announcements, keyed by address; drained on every refresh(). */
  readonly #buffer = new Map<string, DiscoveredInstance>();
  #cache: TorrServerSource[] = [];
  #started = false;
  #stopped = false;
  /** Active refresh() count — stop() only runs when the last refresh ends. */
  #refreshCount = 0;

  constructor(
    providers: ReadonlyArray<DiscoveryProvider | null | undefined>,
    prober: CandidateProber,
    store: TorrServerSourceStore,
    opts: DiscoveryServiceOptions = {},
  ) {
    if (!Array.isArray(providers)) {
      throw new TorrServerError(
        'BAD_REQUEST',
        'discovery providers must be an array (use [null] when discovery is unavailable)',
      );
    }
    if (prober === null || prober === undefined || typeof prober.probe !== 'function') {
      throw new TorrServerError('BAD_REQUEST', 'a candidate prober is required');
    }
    if (store === null || store === undefined) {
      throw new TorrServerError('BAD_REQUEST', 'a TorrServerSourceStore is required');
    }
    this.#providers = providers;
    this.#prober = prober;
    this.#store = store;
    this.#logger = opts.logger ?? NOOP_LOGGER;
    this.#now = opts.now ?? Date.now;
    this.#ttlMs = opts.ttlMs ?? DEFAULT_DISCOVERY_TTL_MS;
    this.#includeLoopback = opts.includeLoopback ?? true;
    this.#loopbackPorts =
      opts.loopbackPorts !== undefined
        ? opts.loopbackPorts.filter(
            (port) => Number.isInteger(port) && port >= 1 && port <= 65535,
          )
        : DEFAULT_LOOPBACK_PROBE_PORTS;
    this.#probeConcurrency = opts.probeConcurrency ?? DEFAULT_PROBE_CONCURRENCY;
    this.#windowMs = opts.announcementWindowMs ?? 0;
    this.#pollMs = opts.announcementPollMs ?? 250;
    this.#sleep =
      opts.sleep ??
      ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.#states = providers.map(() => 'idle');
  }

  /** True when no discovery provider is running (UI: "network search unavailable"). */
  get mdnsUnavailable(): boolean {
    return !this.#states.some((state) => state === 'started');
  }

  /** Starts all providers once; individual failures degrade, never throw. */
  async start(): Promise<void> {
    if (this.#started) {
      return;
    }
    this.#started = true;
    this.#stopped = false;
    this.#states.fill('idle');
    await Promise.all(
      this.#providers.map(async (provider, index) => {
        if (provider === null || provider === undefined) {
          this.#states[index] = 'failed';
          return;
        }
        try {
          await provider.start((candidate) => this.#onCandidate(candidate));
          this.#states[index] = 'started';
        } catch (err) {
          this.#states[index] = 'failed';
          this.#logger.warn(SCOPE, 'discovery provider failed to start', {
            providerIndex: index,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }),
    );
  }

  /** Stops all providers; idempotent. */
  async stop(): Promise<void> {
    if (this.#stopped) {
      return;
    }
    this.#stopped = true;
    this.#started = false;
    this.#refreshCount = 0;
    await Promise.all(
      this.#providers.map(async (provider, index) => {
        if (provider === null || provider === undefined) {
          return;
        }
        try {
          await provider.stop();
        } catch (err) {
          this.#logger.warn(SCOPE, 'discovery provider failed to stop', {
            providerIndex: index,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        this.#states[index] = 'idle';
      }),
    );
  }

  /**
   * Drains announcements, probes candidates, updates the store and returns
   * the sorted source list (loopback -> mDNS -> manual order; see sortSources).
   *
   * With `announcementWindowMs > 0` this is a bounded search (Greptile PR #85
   * F3/F13, ADR-018): poll the announcement buffer every
   * `announcementPollMs` until the window elapses (late mDNS/NsdManager
   * announcements are picked up by later polls) and always stop the providers
   * when the window ends - discovery never keeps browsing afterwards. The
   * caller starts the providers before a windowed refresh (the mobile
   * wrapper restarts them on every manual refresh). Default mode (window 0)
   * is the legacy immediate drain and never touches the provider lifecycle,
   * so TV/web behaviour is unchanged.
   */
  async refresh(): Promise<TorrServerSource[]> {
    if (this.#windowMs <= 0) {
      return this.#refreshOnce();
    }
    this.#refreshCount += 1;
    try {
      const endsAt = this.#now() + this.#windowMs;
      let sources = await this.#refreshOnce();
      while (this.#now() < endsAt) {
        await this.#sleep(Math.max(1, Math.min(this.#pollMs, endsAt - this.#now())));
        sources = await this.#refreshOnce();
      }
      // CodeRabbit PR #85 Doyx/DmEb: one final drain catches announcements
      // that arrived while the last probe was in flight so the current search
      // does not miss nearby servers. Providers stay running — the finally
      // block stops them only when no refresh is in progress (concurrent
      // searches must not stop each other's providers).
      sources = await this.#refreshOnce();
      return sources;
    } finally {
      this.#refreshCount -= 1;
      if (this.#refreshCount <= 0 && !this.#stopped) {
        await this.stop();
      }
    }
  }

  /** One drain/probe/store-update cycle (the former refresh() body). */
  async #refreshOnce(): Promise<TorrServerSource[]> {
    const candidates: DiscoveredInstance[] = [];
    if (this.#includeLoopback) {
      for (const port of this.#loopbackPorts) {
        candidates.push({
          instanceName: 'This device',
          host: LOOPBACK_PROBE_HOST,
          port,
          https: false,
          txt: {},
          source: 'loopback',
        });
      }
    }
    const announced = [...this.#buffer.values()];
    this.#buffer.clear();
    for (const candidate of announced) {
      if (candidate.https && candidate.txt.httpsPort !== undefined) {
        candidates.push({ ...candidate, port: effectivePort(candidate) });
      } else {
        candidates.push(candidate);
      }
    }
    const deduped = dedupeInstances(candidates).filter((candidate) => {
      if (!isValidCandidate(candidate)) {
        this.#logger.debug(SCOPE, 'dropping invalid candidate', {
          host: candidate.host,
          port: candidate.port,
        });
        return false;
      }
      return true;
    });

    const probed = await probeAll(deduped, this.#prober, {
      concurrency: this.#probeConcurrency,
    });
    for (let i = 0; i < probed.length; i += 1) {
      const result = probed[i]!;
      const candidate = deduped[i]!;
      // Failed probes are dropped; auth_required/self_signed are stored so
      // the UI can prompt the user (selection, never automatic connection).
      if (result.result === 'unreachable') {
        continue;
      }
      try {
        await this.#store.upsertDiscovered({
          instanceName: candidate.instanceName,
          host: result.host,
          port: result.port,
          https: result.https,
          version: result.version ?? candidate.txt.version,
          discovery: candidate.source === 'loopback' ? 'loopback' : 'mdns',
        });
      } catch (err) {
        this.#logger.warn(SCOPE, 'candidate rejected by source store', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const now = this.#now();
    for (const source of await this.#store.list()) {
      if (isStaleSource(source, now, this.#ttlMs)) {
        await this.#store.remove(source.sourceId);
      }
    }

    this.#cache = sortSources(await this.#store.list());
    return this.#cache.map((source) => cloneSource(source));
  }

  /** The source list from the last refresh(), sorted; safe to mutate. */
  list(): TorrServerSource[] {
    return this.#cache.map((source) => cloneSource(source));
  }

  #onCandidate(candidate: DiscoveredInstance): void {
    if (typeof candidate?.host !== 'string' || !Number.isInteger(candidate.port)) {
      return; // ignore malformed announcements
    }
    const key = instanceAddressKey(candidate.host, candidate.port);
    const existing = this.#buffer.get(key);
    if (
      existing === undefined ||
      SOURCE_RANK[candidate.source] < SOURCE_RANK[existing.source]
    ) {
      this.#buffer.set(key, candidate);
    }
  }
}