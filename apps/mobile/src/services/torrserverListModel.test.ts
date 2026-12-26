import { describe, expect, it } from 'vitest';

import type { TorrServerSource } from '@omp/torrserver';
import { catalogs } from '../i18n/catalog';
import { buildTorrServerRows } from './torrserverListModel';

// Row-model tests for the TorrServer screen source list (plan task 3).
// Mirrors the apps/client precedent (torrserverSectionModel.ts): title =
// instanceName, subtitle = baseUrl (+ version), i18n KEY strings only -
// no UI text in the model.

function source(over: Partial<TorrServerSource> = {}): TorrServerSource {
  return {
    sourceId: 'src-1',
    kind: 'lan',
    instanceName: 'TorrServer',
    baseUrl: 'http://192.168.1.121:8090',
    discovery: 'manual',
    lastSeenAt: 0,
    ...over,
  };
}

describe('buildTorrServerRows', () => {
  it('returns an empty array for an empty source list', () => {
    expect(buildTorrServerRows([], null, {})).toEqual([]);
  });

  it('marks isActive only for the row matching activeId', () => {
    const sources = [
      source({ sourceId: 'a' }),
      source({ sourceId: 'b' }),
      source({ sourceId: 'c' }),
    ];
    const rows = buildTorrServerRows(sources, 'b', {});
    // Rows are sorted active-first, so assert per sourceId, not by index.
    expect(rows.find((row) => row.sourceId === 'a')?.isActive).toBe(false);
    expect(rows.find((row) => row.sourceId === 'b')?.isActive).toBe(true);
    expect(rows.find((row) => row.sourceId === 'c')?.isActive).toBe(false);
  });

  it('marks no row active when activeId is null or unknown', () => {
    const sources = [source({ sourceId: 'a' }), source({ sourceId: 'b' })];
    expect(buildTorrServerRows(sources, null, {}).every((row) => !row.isActive)).toBe(true);
    expect(
      buildTorrServerRows(sources, 'missing-id', {}).every((row) => !row.isActive),
    ).toBe(true);
  });

  it('maps every probe status to its i18n status key', () => {
    const sources = ['ok', 'auth_required', 'self_signed', 'unreachable', 'probing'].map(
      (status, index) => source({ sourceId: 's-' + String(index) }),
    );
    const statuses: Record<string, 'ok' | 'auth_required' | 'self_signed' | 'unreachable' | 'probing'> = {
      's-0': 'ok',
      's-1': 'auth_required',
      's-2': 'self_signed',
      's-3': 'unreachable',
      's-4': 'probing',
    };
    const rows = buildTorrServerRows(sources, null, statuses);
    expect(rows.map((row) => row.statusKey)).toEqual([
      'torrserver.status.ok',
      'torrserver.status.auth_required',
      'torrserver.status.self_signed',
      'torrserver.status.unreachable',
      'torrserver.status.probing',
    ]);
  });

  it('falls back to the probing status key when a source has no status entry', () => {
    const rows = buildTorrServerRows([source({ sourceId: 'a' })], null, {});
    expect(rows[0]?.statusKey).toBe('torrserver.status.probing');
  });

  it('maps each source kind to its i18n kind key', () => {
    const sources = ['local', 'lan', 'cloud'].map((kind, index) =>
      source({ sourceId: 'k-' + String(index), kind: kind as TorrServerSource['kind'] }),
    );
    const rows = buildTorrServerRows(sources, null, {});
    expect(rows.map((row) => row.kindLabelKey)).toEqual([
      'torrserver.kind.local',
      'torrserver.kind.lan',
      'torrserver.kind.cloud',
    ]);
  });

  it('builds title from instanceName and subtitle from baseUrl (+ version)', () => {
    const sources = [
      source({ sourceId: 'a', instanceName: 'Living room', baseUrl: 'http://10.0.0.5:8090' }),
      source({
        sourceId: 'b',
        instanceName: 'Office',
        baseUrl: 'https://10.0.0.6:8091',
        version: 'MatriX.151',
      }),
    ];
    const rows = buildTorrServerRows(sources, null, {});
    expect(rows[0]).toEqual({
      sourceId: 'a',
      title: 'Living room',
      subtitle: 'http://10.0.0.5:8090',
      kindLabelKey: 'torrserver.kind.lan',
      statusKey: 'torrserver.status.probing',
      isActive: false,
      isRemovable: true,
    });
    expect(rows[1]).toEqual({
      sourceId: 'b',
      title: 'Office',
      subtitle: 'https://10.0.0.6:8091 · MatriX.151',
      kindLabelKey: 'torrserver.kind.lan',
      statusKey: 'torrserver.status.probing',
      isActive: false,
      isRemovable: true,
    });
  });

  it('sorts rows active first, then ok, then the rest (stable within rank)', () => {
    const sources = [
      source({ sourceId: 'ok-1' }),
      source({ sourceId: 'active' }),
      source({ sourceId: 'bad' }),
      source({ sourceId: 'ok-2' }),
    ];
    const statuses = {
      'ok-1': 'ok' as const,
      'ok-2': 'ok' as const,
      active: 'unreachable' as const, // active wins over status rank
      bad: 'unreachable' as const,
    };
    const rows = buildTorrServerRows(sources, 'active', statuses);
    expect(rows.map((row) => row.sourceId)).toEqual(['active', 'ok-1', 'ok-2', 'bad']);
  });

  it('keeps input order for rows of equal rank and does not mutate the input', () => {
    const sources = [
      source({ sourceId: 'a' }),
      source({ sourceId: 'b' }),
      source({ sourceId: 'c' }),
    ];
    const snapshot = sources.map((item) => ({ ...item }));
    const rows = buildTorrServerRows(sources, null, {});
    expect(rows.map((row) => row.sourceId)).toEqual(['a', 'b', 'c']);
    expect(sources).toEqual(snapshot);
  });

  it('marks every real source removable (special local-engine rows come from task 15)', () => {
    const rows = buildTorrServerRows(
      [source({ sourceId: 'a', kind: 'local' }), source({ sourceId: 'b', kind: 'cloud' })],
      null,
      {},
    );
    expect(rows.every((row) => row.isRemovable)).toBe(true);
  });
});

// Task 11 (screen contract): TorrServerScreen renders every row through the
// mobile catalogs (t(row.kindLabelKey) / t(row.statusKey)) and reads the row
// fields below; both contracts are pinned here so a key/shape change breaks
// this test instead of the device UI.
describe('screen label-key contract (task 11)', () => {
  const kinds = ['local', 'lan', 'cloud'] as const;
  const statuses = ['ok', 'auth_required', 'self_signed', 'unreachable', 'probing'] as const;

  it('produces rows whose kind/status keys exist in both catalogs', () => {
    const combos = kinds.flatMap((kind, kindIndex) =>
      statuses.map((status, statusIndex) => ({
        id: 'c-' + String(kindIndex) + '-' + String(statusIndex),
        kind,
        status,
      })),
    );
    const sources = combos.map((combo) => source({ sourceId: combo.id, kind: combo.kind }));
    const statusMap: Record<string, (typeof statuses)[number]> = {};
    for (const combo of combos) {
      statusMap[combo.id] = combo.status;
    }
    const rows = buildTorrServerRows(sources, null, statusMap);
    expect(rows).toHaveLength(kinds.length * statuses.length);
    for (const row of rows) {
      expect(catalogs.ru[row.kindLabelKey], 'ru ' + row.kindLabelKey).toBeTruthy();
      expect(catalogs.en[row.kindLabelKey], 'en ' + row.kindLabelKey).toBeTruthy();
      expect(catalogs.ru[row.statusKey], 'ru ' + row.statusKey).toBeTruthy();
      expect(catalogs.en[row.statusKey], 'en ' + row.statusKey).toBeTruthy();
    }
  });

  it('keeps the exact row shape the screen renders', () => {
    const rows = buildTorrServerRows(
      [
        source({
          sourceId: 'a',
          instanceName: 'TorrServer',
          baseUrl: 'http://10.0.0.5:8090',
          version: 'MatriX.151',
        }),
      ],
      'a',
      { a: 'ok' },
    );
    expect(Object.keys(rows[0] ?? {}).sort()).toEqual([
      'isActive',
      'isRemovable',
      'kindLabelKey',
      'sourceId',
      'statusKey',
      'subtitle',
      'title',
    ]);
    expect(rows[0]?.statusKey).toBe('torrserver.status.ok');
    expect(rows[0]?.isActive).toBe(true);
    expect(rows[0]?.isRemovable).toBe(true);
  });
});