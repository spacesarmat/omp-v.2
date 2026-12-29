// «Год» filter helpers for the mobile catalog: a single year (1999) or a
// year range (1995-2000, also en/em dash) — owner request 2026-12-29.
export interface YearRange {
  from: number;
  to: number;
}

// TMDB has no movies before 1874; 2100 is a safe upper bound for user input.
export const MIN_YEAR = 1874;
export const MAX_YEAR = 2100;

export function decadeRange(decade: number): YearRange {
  return { from: decade, to: decade + 9 };
}

/** Parses «1999» or «1995-2000» (dash variants, optional spaces). Returns
 * null for anything else or out-of-range years; reversed ranges are swapped. */
export function parseYearRange(input: string): YearRange | null {
  const match = /^(\d{4})(?:\s*[-–—]\s*(\d{4}))?$/.exec(input.trim());
  if (match === null) {
    return null;
  }
  let from = Number(match[1]);
  let to = match[2] === undefined ? from : Number(match[2]);
  if (
    from < MIN_YEAR ||
    from > MAX_YEAR ||
    to < MIN_YEAR ||
    to > MAX_YEAR
  ) {
    return null;
  }
  if (from > to) {
    const swap = from;
    from = to;
    to = swap;
  }
  return { from, to };
}

/** Human-readable label: «1999» for one year, «1995–2000» for a range. */
export function formatYearRange(range: YearRange): string {
  return range.from === range.to
    ? String(range.from)
    : `${range.from}–${range.to}`;
}
