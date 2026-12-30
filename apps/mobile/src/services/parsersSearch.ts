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

/** CodeRabbit/Greptile PR #91 (giant response): parser endpoints and the
 * registry are unauthenticated plain HTTP on the LAN, so a spoofed parser can
 * return a huge Results array. Only the first N records are normalized per
 * parser (the UI shows a manageable list; pagination is a follow-up ledger
 * item) - the rest of the body is never touched. */
export const MAX_RESULTS_PER_PARSER = 200;

/**
 * CodeRabbit/Greptile PR #91 (unvalidated registry URL): the registry is open
 * plain HTTP on the LAN, so a spoofed registry entry could point a search at
 * an attacker host and collect the typed query. Validate publicBaseUrl like
 * the billing crate's valid_base_url rule (parseable URL, http/https scheme,
 * non-empty host) BEFORE fetching; malformed entries are skipped (no fetch,
 * no failedParsers entry - the entry never ran).
 */
export function isValidParserBaseUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      url.hostname !== ''
    );
  } catch {
    return false;
  }
}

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
  // CodeRabbit PR #91: Jackett-style records can carry BOTH Link (an HTTP
  // .torrent URL) and MagnetUri; take the first candidate that IS a magnet
  // instead of rejecting MagnetUri when Link is a non-magnet URL.
  const candidates = [nonEmptyString(record.Link), nonEmptyString(record.MagnetUri)];
  const magnet =
    candidates.find((c): c is string => c !== null && c.startsWith('magnet:')) ??
    null;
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
    // CodeRabbit PR #91: the billing contract does not normalize the value
    // (valid_base_url accepts a trailing slash), so strip trailing slashes
    // before joining - otherwise the nginx allowlist 403s on `//api/v2.0`.
    const base = parser.publicBaseUrl.replace(/\/+$/, '');
    const url = `${base}/api/v2.0/indexers/all/results?query=${encodeURIComponent(query)}`;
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
    // CodeRabbit/Greptile PR #91: cap the kept results per parser (a spoofed
    // endpoint can return tens of thousands of records); records past the cap
    // are never normalized or rendered.
    const limit = Math.min(body.Results.length, MAX_RESULTS_PER_PARSER);
    for (let index = 0; index < limit; index += 1) {
      // index = position within the parser response (ids stay unique even
      // when records between kept ones are skipped); unusable records are
      // skipped, and a fully broken body is not a parser failure as long as
      // Results is a valid array.
      const result = normalizeRecord(body.Results[index], parser, index);
      if (result !== null) results.push(result);
    }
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
  // CodeRabbit/Greptile PR #91: skip registry entries whose publicBaseUrl is
  // not a valid http/https URL BEFORE fetching (a spoofed registry entry must
  // not collect the typed query on an attacker host); skipped entries are not
  // search failures and stay out of failedParsers.
  const enabled = opts.parsers.filter((parser) => {
    if (parser.enabled !== true) return false;
    if (isValidParserBaseUrl(parser.publicBaseUrl)) return true;
    console.warn('[omp] parser search: skipped invalid registry url:', parser.id);
    return false;
  });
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

/** Spec §4 (CodeRabbit/Greptile PR #91): the default sort is date desc; when
 * NO result carries a date, fall back to seeds desc (an all-null date set
 * would otherwise keep parser response order). The screen keeps an explicit
 * sort-chip choice instead of re-deriving the default on every result set. */
export function defaultSortKey(results: TorrentResult[]): SortKey {
  return results.length > 0 && results.every((r) => r.date === null)
    ? 'seeds'
    : 'date';
}

/** WatchSheet filter keys (detail screen, owner design pass 2026-12-29). */
export type QualityKey = '2160p' | '1080p' | '720p' | '480p';

const QUALITY_PATTERNS: Record<QualityKey, RegExp> = {
  '2160p': /(?:^|[^0-9])(?:2160p|2160|4k|uhd)(?:[^0-9a-z]|$)/i,
  '1080p': /(?:^|[^0-9])1080p?(?:[^0-9a-z]|$)/i,
  '720p': /(?:^|[^0-9])720p?(?:[^0-9a-z]|$)/i,
  '480p': /(?:^|[^0-9])480p?(?:[^0-9a-z]|$)/i,
};

/** Title-based release filter by season number (S01 / s1 / «1 сезон» /
 * «сезон 1» / «Season 1»), including explicit season ranges («S01-S03»,
 * «1-3 сезон», «сезон 1-3») that contain the selected season (CodeRabbit
 * PR #95). Episode ranges (S01E01-E10) and year ranges do not match. null =
 * no filter; input order is preserved. */
export function filterResultsBySeason(
  results: TorrentResult[],
  season: number | null,
): TorrentResult[] {
  if (season === null) return results;
  const n = String(season);
  const patterns = [
    new RegExp('(?:^|[^a-z0-9])s0*' + n + '(?![0-9])', 'i'),
    new RegExp('(?:^|[^0-9])0*' + n + '\\s*(?:сезон|season)(?![a-z])', 'i'),
    new RegExp('(?:сезон|season)\\s*0*' + n + '(?![0-9])', 'i'),
  ];
  const rangePatterns = [
    /(?:^|[^a-z0-9])s0*(\d+)\s*[-\u2013\u2014]\s*s0*(\d+)(?![0-9a-z])/i,
    /(?:^|[^0-9])0*(\d+)\s*[-\u2013\u2014]\s*0*(\d+)\s*(?:сезон|season)(?![a-z])/i,
    /(?:сезон|season)\s*0*(\d+)\s*[-\u2013\u2014]\s*0*(\d+)(?![0-9a-z])/i,
  ];
  return results.filter((result) => {
    if (patterns.some((re) => re.test(result.title))) return true;
    for (const re of rangePatterns) {
      const match = re.exec(result.title);
      if (match === null) continue;
      const lo = Number(match[1]);
      const hi = Number(match[2]);
      if (Number.isFinite(lo) && Number.isFinite(hi)) {
        const from = Math.min(lo, hi);
        const to = Math.max(lo, hi);
        if (season >= from && season <= to) return true;
      }
    }
    return false;
  });
}

/** Title-based release filter by quality; 2160p also matches 4K/UHD. null =
 * no filter; input order is preserved. */
export function filterResultsByQuality(
  results: TorrentResult[],
  quality: QualityKey | null,
): TorrentResult[] {
  if (quality === null) return results;
  const re = QUALITY_PATTERNS[quality];
  return results.filter((result) => re.test(result.title));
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
      // CodeRabbit PR #91: compare as time values when parseable - the date
      // field is a PublicationDate/PublishDate passthrough, so formats and
      // offsets can differ (string compare would misorder e.g. "…T00:00:00Z"
      // vs "…T00:00:00.100Z"). Fall back to string compare on NaN.
      const at = Date.parse(String(av));
      const bt = Date.parse(String(bv));
      if (Number.isFinite(at) && Number.isFinite(bt)) {
        cmp = at - bt;
      } else {
        const as = String(av);
        const bs = String(bv);
        cmp = as < bs ? -1 : as > bs ? 1 : 0;
      }
    }
    return dir === 'asc' ? cmp : -cmp;
  });
}