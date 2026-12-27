// parsers search service (mobile parsers-search spec §3/§4): registry-driven
// fan-out over enabled parsers -> single Jackett-compatible adapter
// (GET {publicBaseUrl}/api/v2.0/indexers/all/results?query=<q>) -> unified
// TorrentResult -> client-side sort.
//
// Fail-safe conventions mirror billing.ts: ANY per-parser failure (network
// throw, non-2xx, malformed shape, timeout) degrades to failedParsers and a
// fixed code/name-only console tag; response bodies are never logged
// (ADR-023 hygiene). Partial success is allowed: surviving parsers keep
// their results.

import type { ParserEntry } from './billing';
import { errorTag } from './errorTag';

/** One normalized hit (spec §3 unified model; mobile camelCase). */
export interface TorrentResult {
  id: string;
  parserId: string;
  parserName: string;
  title: string;
  magnet: string | null;
  canDownload: boolean;
  sizeBytes: number | null;
  sizeLabel: string | null;
  seeds: number | null;
  peers: number | null;
  date: string | null;
  indexer: string | null;
}

export interface SearchOutcome {
  results: TorrentResult[];
  failedParsers: string[];
}

export type SortKey = 'seeds' | 'peers' | 'date' | 'size';
export type SortDir = 'asc' | 'desc';

/** Spec §3: ~20s per parser (Ulov CF-resolve can be slow). */
export const DEFAULT_TIMEOUT_MS = 20_000;

/** Pure guard for the UI (exported so screens share one definition). */
export function isBlankQuery(q: string): boolean {
  return q.trim().length === 0;
}

/** Failure carrying a fixed log tag (HTTP <status> / BAD_RESPONSE) so the
 * single warn site in searchParsers never logs response bodies. */
class ParserSearchError extends Error {
  readonly tag: string;
  constructor(tag: string) {
    super(tag);
    this.name = 'ParserSearchError';
    this.tag = tag;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** Human size label for a numeric byte size (binary-ish units, one decimal;
 * ruling 2026-12-28: derive when the record carries no string Size label,
 * e.g. 5454608465 -> "5.1 GB"). */
const SIZE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];

function formatSizeLabel(bytes: number): string {
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < SIZE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  // unit is bounded by the loop above; fallback keeps noUncheckedIndexedAccess
  // happy without changing behaviour.
  return `${value.toFixed(1)} ${SIZE_UNITS[unit] ?? 'B'}`;
}

/** Deterministic non-crypto suffix for result ids (display key only; the
 * raw magnet/title never lands in the id). */
function idSuffix(source: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < source.length; i += 1) {
    hash ^= source.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

/** Jackett/Ulov Results record -> TorrentResult; null when the record is
 * unusable (non-object, or empty/non-string Title per the task brief).
 *
 * Field mapping (smoke F1, live shape verified 2026-12-28): Jackett names
 * win (Link/PublicationDate/Indexer), Ulov v2.0 aliases are the fallback
 * (MagnetUri/PublishDate/Tracker). Both magnet candidates must start with
 * `magnet:` to count. `index` is the record position within the parser
 * response and keeps ids unique across duplicate titles (smoke F2). */
function normalizeRecord(
  record: unknown,
  parser: ParserEntry,
  index: number,
): TorrentResult | null {
  if (!isRecord(record)) return null;
  const title = nonEmptyString(record.Title);
  if (title === null) return null;
  const link = nonEmptyString(record.Link) ?? nonEmptyString(record.MagnetUri);
  const magnet = link !== null && link.startsWith('magnet:') ? link : null;
  const indexer =
    nonEmptyString(record.Indexer) ?? nonEmptyString(record.Tracker);
  const sizeBytes = finiteNumber(record.Size);
  return {
    id: `${parser.id}:${indexer ?? ''}:${index}:${idSuffix(magnet ?? title)}`,
    parserId: parser.id,
    parserName: parser.name,
    title,
    magnet,
    canDownload: magnet !== null,
    sizeBytes,
    sizeLabel:
      nonEmptyString(record.Size) ??
      (sizeBytes !== null ? formatSizeLabel(sizeBytes) : null),
    seeds: finiteNumber(record.Seeders),
    peers: finiteNumber(record.Peers),
    date:
      nonEmptyString(record.PublicationDate) ??
      nonEmptyString(record.PublishDate),
    indexer,
  };
}

async function searchParser(
  parser: ParserEntry,
  query: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
): Promise<TorrentResult[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const url = `${parser.publicBaseUrl}/api/v2.0/indexers/all/results?query=${encodeURIComponent(query)}`;
    const res = await fetchFn(url, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) {
      // Status code only - never the response body.
      throw new ParserSearchError(`HTTP ${res.status}`);
    }
    const body: unknown = await res.json();
    if (!isRecord(body) || !Array.isArray(body.Results)) {
      throw new ParserSearchError('BAD_RESPONSE');
    }
    const results: TorrentResult[] = [];
    body.Results.forEach((item, index) => {
      // index = position within the parser response (ids stay unique even
      // when records between kept ones are skipped); unusable records are
      // skipped, and a fully broken body is not a parser failure as long as
      // Results is a valid array.
      const result = normalizeRecord(item, parser, index);
      if (result !== null) results.push(result);
    });
    return results;
  } finally {
    clearTimeout(timer);
  }
}

export async function searchParsers(opts: {
  query: string;
  parsers: ParserEntry[];
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}): Promise<SearchOutcome> {
  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const enabled = opts.parsers.filter((parser) => parser.enabled === true);
  const settled = await Promise.allSettled(
    enabled.map((parser) => searchParser(parser, opts.query, fetchFn, timeoutMs)),
  );
  const results: TorrentResult[] = [];
  const failedParsers: string[] = [];
  settled.forEach((outcome, index) => {
    const parser = enabled[index];
    if (parser === undefined) return;
    if (outcome.status === 'fulfilled') {
      results.push(...outcome.value);
      return;
    }
    failedParsers.push(parser.id);
    const reason = outcome.reason;
    const tag =
      reason instanceof ParserSearchError ? reason.tag : errorTag(reason);
    // Fixed tag only: id + code/name (never response bodies / request data).
    console.warn('[omp] parser search failed:', parser.id, tag);
  });
  return { results, failedParsers };
}

function sortValue(result: TorrentResult, key: SortKey): number | string | null {
  switch (key) {
    case 'seeds':
      return result.seeds;
    case 'peers':
      return result.peers;
    case 'size':
      return result.sizeBytes;
    case 'date':
      return result.date;
  }
}

/** Pure client-side sort (spec §4). Nulls ALWAYS sort last, independent of
 * dir; dir only flips the order of present values. Input is not mutated. */
export function sortResults(
  results: TorrentResult[],
  key: SortKey,
  dir: SortDir,
): TorrentResult[] {
  return [...results].sort((a, b) => {
    const av = sortValue(a, key);
    const bv = sortValue(b, key);
    if (av === null && bv === null) return 0;
    if (av === null) return 1;
    if (bv === null) return -1;
    let cmp: number;
    if (typeof av === 'number' && typeof bv === 'number') {
      cmp = av - bv;
    } else {
      const as = String(av);
      const bs = String(bv);
      cmp = as < bs ? -1 : as > bs ? 1 : 0;
    }
    return dir === 'asc' ? cmp : -cmp;
  });
}