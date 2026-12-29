// Detail-screen watch flow helpers (plan 2026-12-28-catalog-detail Task 2).
// Pure outcome->message mapping for the magnet handoff UI. ADR-023 hygiene:
// only fixed strings are shown; the upstream failure message is never
// surfaced (torrentHandoff.ts:134-147 keeps it for logs only).

import type { HandoffOutcome } from './torrentHandoff';
import type { TorrentResult } from './parsersSearch';

/** Mobile UI audit FIX-5: single source of truth for the handoff success
 * message. The UI screens (WatchSheet, CatalogDetailScreen) compare against
 * this constant to pick the ok style — never retype the literal. */
export const HANDOFF_ADDED_MESSAGE = 'Добавлено в TorrServer';

export function handoffOutcomeMessage(outcome: HandoffOutcome): string {
  switch (outcome.status) {
    case 'added':
      return HANDOFF_ADDED_MESSAGE;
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

/** Greptile PR #92 P2: the registry answered but NO parser can run (empty
 * list, or every parser disabled/invalid), so the search never starts — a
 * setup message must not read as «ничего не найдено» (a completed search with
 * zero hits). Fixed string only (ADR-023; the detail screen's hardcoded-RU
 * pattern, same convention as emptySearchMessage). */
export function noParsersSearchMessage(): string {
  return 'Нет доступных парсеров для поиска';
}

/** Greptile PR #92 P2: the combined results can reach MAX_RESULTS_PER_PARSER
 * (200) per parser, i.e. 400+ pressable rows; only the first cap rows render
 * until «показать ещё» raises the count. Pure slice so the cap behaviour
 * stays unit-testable. */
export const RESULT_RENDER_CAP = 50;

export function visibleResults(
  results: TorrentResult[],
  visibleCount: number,
): TorrentResult[] {
  return results.slice(0, Math.max(0, visibleCount));
}