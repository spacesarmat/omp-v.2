// detailWatch tests (plan Task 2): fixed outcome->message mapping only
// (ADR-023 hygiene: the failed.message is never surfaced).

import { describe, expect, it } from 'vitest';
import { emptySearchMessage, handoffOutcomeMessage } from './detailWatch';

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