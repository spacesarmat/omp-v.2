// Detail-screen watch flow helpers (plan 2026-12-28-catalog-detail Task 2).
// Pure outcome->message mapping for the magnet handoff UI. ADR-023 hygiene:
// only fixed strings are shown; the upstream failure message is never
// surfaced (torrentHandoff.ts:134-147 keeps it for logs only).

import type { HandoffOutcome } from './torrentHandoff';

export function handoffOutcomeMessage(outcome: HandoffOutcome): string {
  switch (outcome.status) {
    case 'added':
      return 'Добавлено в TorrServer';
    case 'auth_failed':
      return 'Нужна авторизация источника TorrServer';
    case 'no_source':
      return 'Нет активного TorrServer-источника';
    case 'failed':
      return 'Не удалось добавить раздачу';
  }
}

/** Empty-search message (review F1): a total parser failure must not read as
 * «ничего не существует» — the failed-parser count is signalled. */
export function emptySearchMessage(failedCount: number): string {
  if (failedCount <= 0) return 'Ничего не найдено';
  const parserWord = failedCount === 1 ? 'парсер' : 'парсера';
  return `Ничего не найдено (${failedCount} ${parserWord} без ответа)`;
}