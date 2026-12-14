import type { TorrServerSource } from './store.js';

/**
 * Discovery candidate handling (plan task 1.5): deduplication by address,
 * priority ordering, TTL pruning and /echo response sanity checks.
 *
 * All functions are pure; the service layer (service.ts) owns the state.
 */

/** A TorrServer instance announced by a platform discovery provider. */
export interface DiscoveredInstance {
  instanceName: string;
  host: string;
  port: number;
  https: boolean;
  /** mDNS TXT records (TorrServer announces version/path/httpsPort). */
  txt: { version?: string; path?: string; httpsPort?: string };
  source: 'mdns' | 'loopback' | 'probe' | 'manual';
}

/**
 * How long a discovered (non-manual) source may stay unseen before refresh()
 * prunes it. 24h: a LAN instance that is offline for a day should not linger,
 * but short network outages must not delete known-good sources.
 */
export const DEFAULT_DISCOVERY_TTL_MS = 24 * 60 * 60 * 1000;

/** Host the service probes first on every refresh (plan task 1.5). */
export const LOOPBACK_PROBE_HOST = '127.0.0.1';

/**
 * Loopback probe range (TorrServer Integration spec, discovery): TorrServer's
 * port is user-configurable, so the local instance may run on any port in the
 * managed-engine range — 8090 by default, 8091..8100 when occupied (the same
 * range task 1.6's LocalEngine.pickPort chooses from; the engine records its
 * actual port in a state file, which apps pass via
 * DiscoveryServiceOptions.loopbackPorts).
 */
const LOOPBACK_PORT_FIRST = 8090;
const LOOPBACK_PORT_LAST = 8100;
export const DEFAULT_LOOPBACK_PROBE_PORTS: readonly number[] = Object.freeze(
  Array.from(
    { length: LOOPBACK_PORT_LAST - LOOPBACK_PORT_FIRST + 1 },
    (_, i) => LOOPBACK_PORT_FIRST + i,
  ),
);

/**
 * Candidate priority when the same (host, port) arrives from several sources
 * (plan task 1.5: loopback -> LAN/mDNS -> probe -> manual). Lower wins;
 * equal priority keeps the first announcement (stable).
 */
const SOURCE_RANK: Record<DiscoveredInstance['source'], number> = {
  loopback: 0,
  mdns: 1,
  probe: 2,
  manual: 3,
};

function bareHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[|\]$/g, '');
}

/** Canonical dedup key: bare (bracket-free, lowercased) host + port. */
export function instanceAddressKey(host: string, port: number): string {
  return `${bareHost(host)}:${port}`;
}

/**
 * Deduplicates candidates by (host, port), keeping the highest-priority
 * source. IPv6 hosts with and without brackets count as the same address.
 * Insertion order of first occurrences is preserved.
 */
export function dedupeInstances(
  instances: readonly DiscoveredInstance[],
): DiscoveredInstance[] {
  const best = new Map<string, DiscoveredInstance>();
  for (const instance of instances) {
    const key = instanceAddressKey(instance.host, instance.port);
    const existing = best.get(key);
    if (
      existing === undefined ||
      SOURCE_RANK[instance.source] < SOURCE_RANK[existing.source]
    ) {
      best.set(key, instance);
    }
  }
  return [...best.values()];
}

const DISCOVERY_RANK: Record<TorrServerSource['discovery'], number> = {
  loopback: 0,
  mdns: 1,
  manual: 2,
};

const KIND_RANK: Record<TorrServerSource['kind'], number> = {
  local: 0,
  lan: 1,
  cloud: 2,
};

/**
 * Display order (plan task 1.5: loopback -> LAN -> cloud -> manual):
 * discovery kind, then location kind, then freshest first, then sourceId for
 * determinism. Returns a new array; the input is not mutated.
 */
export function sortSources(sources: readonly TorrServerSource[]): TorrServerSource[] {
  return [...sources].sort((a, b) => {
    const byDiscovery = DISCOVERY_RANK[a.discovery] - DISCOVERY_RANK[b.discovery];
    if (byDiscovery !== 0) {
      return byDiscovery;
    }
    const byKind = KIND_RANK[a.kind] - KIND_RANK[b.kind];
    if (byKind !== 0) {
      return byKind;
    }
    if (a.lastSeenAt !== b.lastSeenAt) {
      return b.lastSeenAt - a.lastSeenAt;
    }
    return a.sourceId.localeCompare(b.sourceId);
  });
}

/**
 * A source is stale when it has not been seen for longer than the TTL.
 * Manual sources are NEVER stale (explicit user configuration).
 */
export function isStaleSource(
  source: TorrServerSource,
  now: number,
  ttlMs: number = DEFAULT_DISCOVERY_TTL_MS,
): boolean {
  if (source.discovery === 'manual') {
    return false;
  }
  return now - source.lastSeenAt > ttlMs;
}

/** Filters out stale non-manual sources (plan task 1.5 TTL rule). */
export function pruneStaleSources(
  sources: readonly TorrServerSource[],
  now: number,
  ttlMs: number = DEFAULT_DISCOVERY_TTL_MS,
): TorrServerSource[] {
  return sources.filter((source) => !isStaleSource(source, now, ttlMs));
}

/** TorrServer-like version tokens (`3.20`, `MatriX.149`, `1.0.0-beta.1`). */
const ECHO_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+~-]{0,31}$/;

/**
 * Sanity check for `GET /echo` bodies: a TorrServer answers with a short
 * version token, while another app occupying port 8090 may answer with HTML,
 * JSON or garbage. Such candidates are dropped (plan task 1.5).
 */
export function isPlausibleEchoVersion(value: string): boolean {
  return ECHO_VERSION_PATTERN.test(value.trim());
}