import { describe, expect, it } from 'vitest';
import { deriveHealth, isValidEngineId } from './types.js';

describe('isValidEngineId', () => {
  it('accepts ids matching the EngineId schema pattern', () => {
    // Edge cases mirrored from the Rust test `engine_id_pattern_edges`.
    expect(isValidEngineId('a')).toBe(true);
    expect(isValidEngineId('b')).toBe(true);
    expect(isValidEngineId('network-torrserver')).toBe(true);
    expect(isValidEngineId('rust-local')).toBe(true);
  });

  it('rejects empty, boundary and foreign-character ids', () => {
    expect(isValidEngineId('')).toBe(false);
    expect(isValidEngineId('-lead')).toBe(false);
    expect(isValidEngineId('trail-')).toBe(false);
    expect(isValidEngineId('double--hyphen')).toBe(false);
    expect(isValidEngineId('UPPER')).toBe(false);
    expect(isValidEngineId('under_score')).toBe(false);
  });
});

describe('deriveHealth', () => {
  it('maps ready -> healthy (design lines 191-192)', () => {
    expect(deriveHealth({ state: 'ready', message: null }, 'rust-local')).toEqual({
      engineId: 'rust-local',
      status: 'healthy',
      message: null,
    });
  });

  it('maps initializing -> degraded and passes the message through', () => {
    expect(deriveHealth({ state: 'initializing', message: 'starting' }, 'rust-local')).toEqual({
      engineId: 'rust-local',
      status: 'degraded',
      message: 'starting',
    });
  });

  it('maps stopped -> unavailable with a null message', () => {
    expect(deriveHealth({ state: 'stopped', message: null }, 'network-torrserver')).toEqual({
      engineId: 'network-torrserver',
      status: 'unavailable',
      message: null,
    });
  });

  it('maps error -> unavailable and passes the message through', () => {
    expect(deriveHealth({ state: 'error', message: 'boom' }, 'network-torrserver')).toEqual({
      engineId: 'network-torrserver',
      status: 'unavailable',
      message: 'boom',
    });
  });

  it('passes engineId through to the health object unchanged', () => {
    const health = deriveHealth({ state: 'ready', message: null }, 'engine-x-2');
    expect(health.engineId).toBe('engine-x-2');
  });
});