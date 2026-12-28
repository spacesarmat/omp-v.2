// omp-billing parsers-registry client (parsers+billing spec §5.4). The base
// URL is a module constant per the owner decision 2026-12-26 (ZimaOS/nginx
// proxy; precedent for a hardcoded URL lives in data/torrserver-update.ts
// RELEASES_URL). The registry endpoint is OPEN (owner decision: no auth, no
// keys - billing crate report §5), so no storage/secrets seam is needed.
//
// Wire contract (task-billing-crate-report.md §5): GET /v1/billing/parsers ->
// {"parsers":[...]} camelCase ParserView; createdAt/updatedAt are epoch-ms
// NUMBERS (crate deviation #3), status healthy/unhealthy/unknown, no keys.
// TIMESTAMP CHOICE: epoch-ms values are KEPT AS NUMBERS (not normalized to
// ISO) - the registry has no UI consumer yet (parser search = separate ТЗ),
// and epoch-ms avoids timezone/localization drift; both fields are optional
// passthrough so a missing timestamp never invalidates an entry.
//
// Fail-safe (spec §5.4): ANY failure (network throw, non-2xx, malformed
// shape) degrades to null; getParsers() never throws and never logs response
// bodies. Failures stay observable via code/name-only console tags (same
// ADR-023 hygiene as the '[omp] wiring preload failed' pattern).

import { errorTag } from './errorTag';

/** Owner decision 2026-12-26: ZimaOS/nginx proxy (OMP_PROXY_PORT). */
export const BILLING_BASE_URL = 'http://192.168.1.191:8088';

/** CodeRabbit PR #92 (Minor): registry-request deadline. React Native's fetch
 * has no default timeout, so a registry that connects but never responds left
 * getParsers() pending forever («Смотреть» stuck in «Ищу…» with no in-screen
 * recovery). Same value/pattern as parsersSearch.DEFAULT_TIMEOUT_MS; the abort
 * degrades to the documented fail-safe null. */
export const REGISTRY_TIMEOUT_MS = 20_000;

/** One open-registry entry (crate ParserView, camelCase; no keys). */
export interface ParserEntry {
  id: string;
  /** Registry kind: 'ulov' | 'jackett' (crate CHECK constraint). */
  kind: string;
  name: string;
  /** Public proxy base URL (nginx /v1/parsers/<kind>/...). */
  publicBaseUrl: string;
  enabled: boolean;
  /** Cached health verdict: 'healthy' | 'unhealthy' | 'unknown'. */
  status: string;
  /** Epoch-ms (crate contract); optional passthrough, kept as number. */
  createdAt?: number;
  updatedAt?: number;
}

export interface BillingClient {
  /** Open registry fetch; null on ANY failure (never throws). */
  getParsers(): Promise<ParserEntry[] | null>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseParser(value: unknown): ParserEntry | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== 'string' || value.id === '') return null;
  if (typeof value.kind !== 'string' || value.kind === '') return null;
  if (typeof value.name !== 'string') return null;
  if (typeof value.publicBaseUrl !== 'string' || value.publicBaseUrl === '') {
    return null;
  }
  if (typeof value.enabled !== 'boolean') return null;
  if (typeof value.status !== 'string' || value.status === '') return null;
  const entry: ParserEntry = {
    id: value.id,
    kind: value.kind,
    name: value.name,
    publicBaseUrl: value.publicBaseUrl,
    enabled: value.enabled,
    status: value.status,
  };
  // Optional epoch-ms passthrough: kept only when the crate sent finite
  // numbers; a malformed timestamp is dropped, the entry stays usable.
  if (typeof value.createdAt === 'number' && Number.isFinite(value.createdAt)) {
    entry.createdAt = value.createdAt;
  }
  if (typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt)) {
    entry.updatedAt = value.updatedAt;
  }
  return entry;
}

export function createBillingClient(
  fetchFn: typeof fetch = globalThis.fetch,
  timeoutMs: number = REGISTRY_TIMEOUT_MS,
): BillingClient {
  async function getParsers(): Promise<ParserEntry[] | null> {
    // CodeRabbit PR #92 (Minor): bound the request with an AbortController
    // deadline (parsersSearch.searchParser pattern) - the timer covers the
    // fetch AND the body read, and is always cleared on settle; an abort
    // rejects through the catch below and degrades to null (fail-safe
    // contract, UI shows the registry-unavailable message).
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchFn(`${BILLING_BASE_URL}/v1/billing/parsers`, {
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!res.ok) {
        // Status code only - never the response body.
        console.warn('[omp] billing parsers unavailable: HTTP', res.status);
        return null;
      }
      const body: unknown = await res.json();
      if (!isRecord(body) || !Array.isArray(body.parsers)) {
        // Fixed tag only - never the response body (CodeRabbit PR #86:
        // a 200 with a malformed shape must not vanish silently).
        console.warn('[omp] billing parsers unavailable: BAD_RESPONSE');
        return null;
      }
      const parsers: ParserEntry[] = [];
      for (const item of body.parsers) {
        const entry = parseParser(item);
        // Strict shape: one malformed entry fails the whole read (the crate
        // validates kinds/ids on write, so a bad entry is a contract break).
        if (entry === null) {
          console.warn('[omp] billing parsers unavailable: BAD_RESPONSE');
          return null;
        }
        parsers.push(entry);
      }
      return parsers;
    } catch (error) {
      // Fail-safe: code/name ONLY (never the response body / request data).
      console.warn('[omp] billing parsers fetch failed:', errorTag(error));
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  return { getParsers };
}