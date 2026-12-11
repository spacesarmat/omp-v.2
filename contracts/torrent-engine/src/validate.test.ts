import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  validateAddTorrentRequest,
  validateEngineCapabilities,
  validateEngineError,
  validateEngineEvent,
  validateEngineHealth,
  validateEngineManagerConfig,
  validateEngineStatus,
  validateTorrentStatus,
} from './validate.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixturesDir = join(here, '..', 'fixtures');

function loadFixture(rel: string): unknown {
  return JSON.parse(readFileSync(join(fixturesDir, rel), 'utf8'));
}

function fixtureNames(dir: 'valid' | 'invalid'): string[] {
  return readdirSync(join(fixturesDir, dir))
    .filter((f) => f.endsWith('.json'))
    .sort();
}

describe('fixtures (shared with future Rust serde tests, plan Phase 2)', () => {
  it.each(fixtureNames('valid'))('accepts valid/%s', (name) => {
    const data = loadFixture(join('valid', name));
    // Every valid fixture must be accepted by at least one model validator
    // and rejected by none that claims it; simplest robust check: it validates
    // against the model it was named after.
    const model = name.replace(/\.json$/, '');
    const results = [
      validateAddTorrentRequest(data),
      validateTorrentStatus(data),
      validateEngineError(data),
      validateEngineEvent(data),
      validateEngineStatus(data),
      validateEngineManagerConfig(data),
      validateEngineCapabilities(data),
      validateEngineHealth(data),
    ];
    const accepted = results.filter((r) => r.valid);
    expect(accepted.length).toBeGreaterThan(0);
    // The fixture must be valid for its named model.
    const byModel: Record<
      string,
      ReturnType<typeof validateAddTorrentRequest>
    > = {
      'add-torrent-request': validateAddTorrentRequest(data),
      'torrent-status': validateTorrentStatus(data),
      'engine-error': validateEngineError(data),
      'engine-event-torrent-added': validateEngineEvent(data),
      'engine-status': validateEngineStatus(data),
      'engine-manager-config': validateEngineManagerConfig(data),
      'engine-capabilities': validateEngineCapabilities(data),
      'engine-health': validateEngineHealth(data),
    };
    expect(byModel[model]?.valid).toBe(true);
  });

  it.each(fixtureNames('invalid'))('rejects invalid/%s', (name) => {
    const data = loadFixture(join('invalid', name));
    const results = [
      validateAddTorrentRequest(data),
      validateTorrentStatus(data),
      validateEngineError(data),
      validateEngineEvent(data),
      validateEngineStatus(data),
      validateEngineManagerConfig(data),
      validateEngineCapabilities(data),
      validateEngineHealth(data),
    ];
    expect(results.every((r) => !r.valid)).toBe(true);
  });
});

describe('validateAddTorrentRequest', () => {
  const base = loadFixture('valid/add-torrent-request.json');

  it('accepts the minimal valid request', () => {
    expect(validateAddTorrentRequest(base).valid).toBe(true);
  });

  it('rejects missing uri', () => {
    const rest = { ...(base as Record<string, unknown>) };
    delete rest.uri;
    const result = validateAddTorrentRequest(rest);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.errors.some((e) => e.includes('uri'))).toBe(true);
    }
  });

  it('rejects unknown extra property (additionalProperties: false)', () => {
    const result = validateAddTorrentRequest({ ...base, extra: 1 });
    expect(result.valid).toBe(false);
  });

  it('rejects non-plain-object input', () => {
    class Fake {}
    expect(validateAddTorrentRequest(new Fake()).valid).toBe(false);
    expect(validateAddTorrentRequest(null).valid).toBe(false);
    expect(validateAddTorrentRequest('string').valid).toBe(false);
  });
});

describe('validateTorrentStatus', () => {
  const base = loadFixture('valid/torrent-status.json');

  it('rejects progress outside 0..1', () => {
    const result = validateTorrentStatus({ ...base, progress: 2 });
    expect(result.valid).toBe(false);
  });

  it('rejects unknown state', () => {
    const result = validateTorrentStatus({ ...base, state: 'exploded' });
    expect(result.valid).toBe(false);
  });

  it('rejects non-hex infoHash', () => {
    const result = validateTorrentStatus({
      ...base,
      infoHash: 'zz'.repeat(20),
    });
    expect(result.valid).toBe(false);
  });
});

describe('validateEngineEvent', () => {
  it('accepts each discriminator variant', () => {
    const variants = [
      { type: 'torrent-added', infoHash: 'a'.repeat(40), name: 'x' },
      { type: 'torrent-completed', infoHash: 'a'.repeat(40), name: 'x' },
      {
        type: 'torrent-progress',
        infoHash: 'a'.repeat(40),
        progress: 0.5,
        downloadRateBps: 1,
      },
      { type: 'engine-stopped' },
    ];
    for (const v of variants) {
      expect(validateEngineEvent(v).valid, JSON.stringify(v)).toBe(true);
    }
  });

  it('rejects unknown discriminator', () => {
    expect(validateEngineEvent({ type: 'nope' }).valid).toBe(false);
  });
});

describe('validateEngineStatus', () => {
  it('accepts null message', () => {
    expect(validateEngineStatus({ state: 'ready', message: null }).valid).toBe(
      true,
    );
  });

  it('accepts string message', () => {
    expect(
      validateEngineStatus({ state: 'initializing', message: 'loading' }).valid,
    ).toBe(true);
  });

  it('rejects unknown state', () => {
    expect(validateEngineStatus({ state: 'weird', message: null }).valid).toBe(
      false,
    );
  });
});

describe('Engine Manager contract (TOR-005, plan Phase 1)', () => {
  it('accepts a valid engine manager config', () => {
    const result = validateEngineManagerConfig({
      preferredEngine: 'network-torrserver',
      fallbackEngine: 'rust-local',
      fallbackPolicy: 'prefer-network',
    });
    expect(result.valid).toBe(true);
  });

  it('rejects unknown fallback policy', () => {
    const result = validateEngineManagerConfig({
      preferredEngine: 'network-torrserver',
      fallbackEngine: 'rust-local',
      fallbackPolicy: 'prefer-magic',
    });
    expect(result.valid).toBe(false);
  });

  it('rejects missing fallbackEngine', () => {
    const result = validateEngineManagerConfig({
      preferredEngine: 'network-torrserver',
      fallbackPolicy: 'prefer-network',
    });
    expect(result.valid).toBe(false);
  });

  it('rejects engineId with invalid pattern', () => {
    const result = validateEngineManagerConfig({
      preferredEngine: 'Network TorrServer',
      fallbackEngine: 'rust_local',
      fallbackPolicy: 'local-only',
    });
    expect(result.valid).toBe(false);
  });

  it('accepts a valid capabilities matrix', () => {
    const result = validateEngineCapabilities({
      kind: 'network-torrserver',
      canAddTorrent: true,
      canRemove: true,
      canPauseResume: true,
      canStream: true,
      canSeed: false,
      requiresNetwork: true,
      maxConcurrentTorrents: 10,
    });
    expect(result.valid).toBe(true);
  });

  it('rejects unknown engine kind', () => {
    const result = validateEngineCapabilities({
      kind: 'libtorrent',
      canAddTorrent: true,
      canRemove: true,
      canPauseResume: true,
      canStream: true,
      canSeed: true,
      requiresNetwork: true,
      maxConcurrentTorrents: 0,
    });
    expect(result.valid).toBe(false);
  });

  it('rejects negative maxConcurrentTorrents', () => {
    const result = validateEngineCapabilities({
      kind: 'rust-local',
      canAddTorrent: true,
      canRemove: true,
      canPauseResume: true,
      canStream: true,
      canSeed: true,
      requiresNetwork: false,
      maxConcurrentTorrents: -1,
    });
    expect(result.valid).toBe(false);
  });

  it('accepts healthy and degraded health with null/string message', () => {
    expect(
      validateEngineHealth({
        engineId: 'rust-local',
        status: 'healthy',
        message: null,
      }).valid,
    ).toBe(true);
    expect(
      validateEngineHealth({
        engineId: 'rust-local',
        status: 'degraded',
        message: 'DHT bootstrap slow',
      }).valid,
    ).toBe(true);
  });

  it('rejects unknown health status', () => {
    expect(
      validateEngineHealth({
        engineId: 'rust-local',
        status: 'ok',
        message: null,
      }).valid,
    ).toBe(false);
  });
});