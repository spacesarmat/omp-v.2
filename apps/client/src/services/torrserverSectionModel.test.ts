import { describe, it, expect } from 'vitest';
import {
  isValidSourceUrl,
  buildRows,
  kindLabelKey,
} from './torrserverSectionModel';
import type { TorrServerSource } from '@omp/torrserver';

function source(over: Partial<TorrServerSource> = {}): TorrServerSource {
  return {
    sourceId: 'id-1',
    kind: 'lan',
    instanceName: 'TorrServer',
    baseUrl: 'http://192.168.1.5:8090',
    discovery: 'mdns',
    lastSeenAt: 1000,
    ...over,
  } as TorrServerSource;
}

describe('isValidSourceUrl', () => {
  it('accepts http and https URLs with a host', () => {
    expect(isValidSourceUrl('http://192.168.1.5:8090')).toBe(true);
    expect(isValidSourceUrl('https://example.com')).toBe(true);
  });

  it('rejects garbage', () => {
    expect(isValidSourceUrl('')).toBe(false);
    expect(isValidSourceUrl('not a url')).toBe(false);
    expect(isValidSourceUrl('ftp://example.com')).toBe(false);
  });
});

describe('buildRows', () => {
  it('maps sources to display rows with version and loopback flag', () => {
    const rows = buildRows([
      source(),
      source({ sourceId: 'id-2', baseUrl: 'http://127.0.0.1:8090', discovery: 'loopback', version: '3.20' }),
      source({ sourceId: 'id-3', discovery: 'manual', version: undefined }),
    ]);

    expect(rows).toHaveLength(3);
    expect(rows[0]?.title).toBe('TorrServer');
    expect(rows[0]?.subtitle).toBe('http://192.168.1.5:8090');
    expect(rows[0]?.loopback).toBe(false);
    expect(rows[0]?.kindLabelKey).toBe('settings.torrserver.kind.mdns');
    expect(rows[1]?.loopback).toBe(true);
    expect(rows[1]?.subtitle).toBe('http://127.0.0.1:8090 · 3.20');
    expect(rows[2]?.kindLabelKey).toBe('settings.torrserver.kind.manual');
  });
});

describe('kindLabelKey', () => {
  it('maps discovery kinds to i18n keys', () => {
    expect(kindLabelKey('mdns')).toBe('settings.torrserver.kind.mdns');
    expect(kindLabelKey('manual')).toBe('settings.torrserver.kind.manual');
    expect(kindLabelKey('loopback')).toBe('settings.torrserver.kind.loopback');
  });
});