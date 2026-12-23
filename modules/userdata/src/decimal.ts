/**
 * Compare two decimal epoch strings using string operations only — no
 * big-integer types (Chromium 53 / chrome53 bundle constraint, ADR-030
 * slice 2; the module guard test forbids them in production code). Epochs
 * are non-negative integer decimal strings (ms timestamps); leading zeros
 * allowed. Returns -1 | 0 | 1. Invalid input (empty, non-digit) throws a
 * plain Error — callers pass values that were validated upstream.
 */
export function compareDecimalStrings(a: string, b: string): number {
  const ta = trimLeadingZeros(a);
  const tb = trimLeadingZeros(b);
  if (ta.length !== tb.length) return ta.length < tb.length ? -1 : 1;
  if (ta === tb) return 0;
  return ta < tb ? -1 : 1; // same length ⇒ lexicographic == numeric
}

function trimLeadingZeros(s: string): string {
  if (!/^\d+$/.test(s)) throw new Error('compareDecimalStrings: invalid decimal string');
  let i = 0;
  while (i < s.length - 1 && s[i] === '0') i += 1;
  return s.slice(i);
}
