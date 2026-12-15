import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DISCOVERY_TTL_MS,
  dedupeInstances,
  isPlausibleEchoVersion,
  isStaleSource,
  pruneStaleSources,
  sortSources,
  type DiscoveredInstance,
} from './candidates.js';
import type { TorrServerSource } from './store.js';

function instance(over: Partial<DiscoveredInstance> & { host: string; port: number }): DiscoveredInstance {
  return {
    instanceName: over.instanceName ?? 'TorrServer',
    host: over.host,
    port: over.port,
    https: over.https ?? false,
    txt: over.txt ?? {},
    source: over.source ?? 'mdns',
  };
}

function source(over: Partial<TorrServerSource> & { sourceId: string }): TorrServerSource {
  return {
    kind: 'lan',
    instanceName: 'TorrServer',
    baseUrl: 'http://192.168.1.10:8090',
    discovery: 'mdns',
    lastSeenAt: 0,
    ...over,
  };
}

describe('dedupeInstances', () => {
  it('keeps the highest-priority source for the same (host, port)', () => {
    const out = dedupeInstances([
      instance({ host: '192.168.1.10', port: 8090, source: 'mdns' }),
      instance({ host: '192.168.1.10', port: 8090, source: 'loopback' }),
      instance({ host: '192.168.1.10', port: 8090, source: 'probe' }),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]?.source).toBe('loopback');
  });

  it('keeps distinct addresses', () => {
    const out = dedupeInstances([
      instance({ host: '192.168.1.10', port: 8090 }),
      instance({ host: '192.168.1.11', port: 8090 }),
      instance({ host: '192.168.1.10', port: 8091 }),
    ]);
    expect(out).toHaveLength(3);
  });

  it('treats IPv6 hosts with and without brackets as the same address', () => {
    const out = dedupeInstances([
      instance({ host: '::1', port: 8090, source: 'mdns' }),
      instance({ host: '[::1]', port: 8090, source: 'loopback' }),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]?.source).toBe('loopback');
  });

  it('is stable for equal priorities (first wins)', () => {
    const out = dedupeInstances([
      instance({ host: '192.168.1.10', port: 8090, source: 'mdns', instanceName: 'first' }),
      instance({ host: '192.168.1.10', port: 8090, source: 'mdns', instanceName: 'second' }),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]?.instanceName).toBe('first');
  });
});

describe('sortSources', () => {
  it('orders loopback -> mdns -> probe-equivalent -> manual, then kind, then freshness', () => {
    const loop = source({
      sourceId: 'l',
      discovery: 'loopback',
      kind: 'local',
      baseUrl: 'http://127.0.0.1:8090',
    });
    const lan = source({ sourceId: 'm1', discovery: 'mdns', kind: 'lan', lastSeenAt: 100 });
    const cloud = source({
      sourceId: 'c1',
      discovery: 'mdns',
      kind: 'cloud',
      baseUrl: 'https://cloud.example:8090',
      lastSeenAt: 100,
    });
    const manual = source({
      sourceId: 'man',
      discovery: 'manual',
      kind: 'lan',
      baseUrl: 'https://tv.example:8090',
      lastSeenAt: 50,
    });
    const sorted = sortSources([manual, cloud, loop, lan]);
    expect(sorted.map((s) => s.sourceId)).toEqual(['l', 'm1', 'c1', 'man']);
  });

  it('newer lastSeenAt wins within equal discovery+kind', () => {
    const a = source({ sourceId: 'a', lastSeenAt: 10 });
    const b = source({ sourceId: 'b', lastSeenAt: 20 });
    expect(sortSources([a, b]).map((s) => s.sourceId)).toEqual(['b', 'a']);
  });

  it('does not mutate the input array', () => {
    const input = [
      source({ sourceId: 'a', discovery: 'manual' }),
      source({ sourceId: 'b', discovery: 'loopback', kind: 'local', baseUrl: 'http://127.0.0.1:8090' }),
    ];
    sortSources(input);
    expect(input.map((s) => s.sourceId)).toEqual(['a', 'b']);
  });
});

describe('TTL pruning', () => {
  it('drops non-manual sources older than the TTL', () => {
    const stale = source({ sourceId: 'stale', lastSeenAt: 1000 });
    const fresh = source({ sourceId: 'fresh', lastSeenAt: 2000 });
    const kept = pruneStaleSources([stale, fresh], 2000 + DEFAULT_DISCOVERY_TTL_MS - 1);
    expect(kept.map((s) => s.sourceId)).toEqual(['fresh']);
  });

  it('never prunes manual sources', () => {
    const manual = source({
      sourceId: 'man',
      discovery: 'manual',
      lastSeenAt: 0,
      baseUrl: 'https://tv.example:8090',
    });
    const kept = pruneStaleSources([manual], 10 * DEFAULT_DISCOVERY_TTL_MS);
    expect(kept.map((s) => s.sourceId)).toEqual(['man']);
  });

  it('boundary: exactly TTL old is kept (strictly older is stale)', () => {
    const edge = source({ sourceId: 'edge', lastSeenAt: 1000 });
    expect(isStaleSource(edge, 1000 + DEFAULT_DISCOVERY_TTL_MS)).toBe(false);
    expect(isStaleSource(edge, 1000 + DEFAULT_DISCOVERY_TTL_MS + 1)).toBe(true);
  });
});

describe('isPlausibleEchoVersion', () => {
  it('accepts TorrServer-like version tokens', () => {
    expect(isPlausibleEchoVersion('3.20')).toBe(true);
    expect(isPlausibleEchoVersion('MatriX.149')).toBe(true);
    expect(isPlausibleEchoVersion('1.0.0-beta.1')).toBe(true);
  });

  it('rejects HTML/JSON and empty responses (port occupied by another app)', () => {
    expect(isPlausibleEchoVersion('')).toBe(false);
    expect(isPlausibleEchoVersion('<html><head>x</head></html>')).toBe(false);
    expect(isPlausibleEchoVersion('{"error":"not found"}')).toBe(false);
    expect(isPlausibleEchoVersion('a'.repeat(33))).toBe(false);
    expect(isPlausibleEchoVersion('has space and /slash')).toBe(false);
  });
});