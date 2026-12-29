// Catalog card title truncation (design pass 2026-12-29, simplified follow-up):
// long names used to be cut mid-word («Специальный ко…»). This pure helper
// shortens the string to a FIXED character budget on a WORD boundary and
// appends one ellipsis. No width/font-size estimates: callers pass constant
// budgets (TITLE_MAX_CHARS for the 2-line title). A single word longer than the budget is never
// split here — it is returned unchanged.

/** Ellipsis appended when a title is shortened. */
export const TITLE_ELLIPSIS = '…';

/**
 * Shorten `text` to at most `maxChars` characters (ellipsis included), cutting
 * only at a space. Strings within the budget are returned unchanged. Trailing
 * punctuation/spaces before the ellipsis are dropped. When the budget falls
 * inside the first word (no space to cut at), the text is returned unchanged
 * so a word is never split mid-word.
 */
export function truncateByWords(text: string, maxChars: number): string {
  if (maxChars <= 0) return TITLE_ELLIPSIS;
  if (text.length <= maxChars) return text;
  // Room for the text itself: the ellipsis takes one character.
  const slice = text.slice(0, maxChars - TITLE_ELLIPSIS.length);
  const lastSpace = slice.lastIndexOf(' ');
  if (lastSpace <= 0) return text;
  const trimmed = slice.slice(0, lastSpace).replace(/[\s.,;:!?–—-]+$/u, '');
  if (trimmed === '') return text;
  return trimmed + TITLE_ELLIPSIS;
}

// Owner 2026-12-29: TMDB genre names come in mixed case («мультфильм»,
// «Боевик и Приключения») — every genre label in the catalog and in the detail
// card starts with a capital (moved here from CatalogScreen so the detail
// screen reuses the same helper).
export function capitalizeFirst(value: string): string {
  return value.length === 0 ? value : value.charAt(0).toUpperCase() + value.slice(1);
}
