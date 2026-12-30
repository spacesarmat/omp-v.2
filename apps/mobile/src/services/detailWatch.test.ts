// detailWatch tests (plan Task 2): fixed outcome->message mapping only
// (ADR-023 hygiene: the failed.message is never surfaced).

import { describe, expect, it } from 'vitest';
import {
  emptySearchMessage,
  handoffOutcomeMessage,
  noParsersSearchMessage,
  RESULT_RENDER_CAP,
  visibleResults,
} from './detailWatch';
import type { TorrentResult } from './parsersSearch';

describe('handoffOutcomeMessage', () => {
  it('maps added to the success message', () => {
    expect(handoffOutcomeMessage({ status: 'added', info: {} })).toBe(
      'Добавлено в TorrServer',
    );
  });

  it('maps auth_failed to the authorization prompt', () => {
    expect(handoffOutcomeMessage({ status: 'auth_failed' })).toBe(
      'Нужна авторизация источника TorrServer',
    );
  });

  it('maps no_source to the missing-source message', () => {
    expect(handoffOutcomeMessage({ status: 'no_source' })).toBe(
      'Нет активного TorrServer-источника',
    );
  });

  it('maps failed to the fixed message, never the upstream message', () => {
    expect(handoffOutcomeMessage({ status: 'failed', message: 'secret detail' })).toBe(
      'Не удалось добавить раздачу',
    );
  });
});

describe('emptySearchMessage', () => {
  it('plain message when no parser failed', () => {
    expect(emptySearchMessage(0)).toBe('Ничего не найдено');
  });

  it('signals parser failures so a total failure is not read as "nothing exists"', () => {
    expect(emptySearchMessage(2)).toBe('Ничего не найдено (2 парсера без ответа)');
    expect(emptySearchMessage(1)).toBe('Ничего не найдено (1 парсер без ответа)');
  });
});

// Greptile PR #92 P2: an empty/all-disabled registry never runs the search -
// the setup message must be distinct from a completed empty search.
describe('noParsersSearchMessage', () => {
  it('is distinct from the empty-search message', () => {
    expect(noParsersSearchMessage()).not.toBe(emptySearchMessage(0));
    expect(noParsersSearchMessage()).toBe('Нет доступных парсеров для поиска');
  });
});

// Greptile PR #92 P2: rendered-row cap for the combined results list.
describe('visibleResults', () => {
  function result(id: string): TorrentResult {
    return {
      id,
      parserId: 'p',
      parserName: 'parser',
      title: id,
      magnet: null,
      canDownload: false,
      sizeBytes: null,
      sizeLabel: null,
      seeds: null,
      peers: null,
      date: null,
      indexer: null,
    };
  }

  it('caps the rendered rows at the given count', () => {
    const results = Array.from({ length: 120 }, (_, i) => result(String(i)));
    expect(visibleResults(results, RESULT_RENDER_CAP)).toHaveLength(RESULT_RENDER_CAP);
    expect(visibleResults(results, 3).map((r) => r.id)).toEqual(['0', '1', '2']);
  });

  it('returns everything when the count covers the list', () => {
    const results = [result('a'), result('b')];
    expect(visibleResults(results, RESULT_RENDER_CAP)).toHaveLength(2);
  });

  it('treats a negative count as empty', () => {
    expect(visibleResults([result('a')], -5)).toHaveLength(0);
  });
});