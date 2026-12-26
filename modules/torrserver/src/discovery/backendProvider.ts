import { NOOP_LOGGER, type Logger } from '@omp/diagnostics';
import type { DiscoveredInstance } from './candidates.js';
import type { DiscoveryProvider } from './service.js';

/**
 * Backend instances discovery provider (ADR-033): one DiscoveryProvider that
 * fetches the self-hosted backend's `GET /v1/torrserver/instances` (metadata
 * only) and replays the list as `mdns`-source candidates. For TV/web
 * runtimes without platform mDNS this is the LAN discovery path; the ADR-018
 * fallback chain (QR → cloud → manual) stays untouched when the endpoint is
 * unavailable (backend bridge off, no token, network errors).
 *
 * Security: the endpoint answer is untrusted - no automatic connection and
 * no credentials are attached here (ADR-018 Security); the discovery service
 * probes candidates unauthenticated and the user selects explicitly.
 */

/** Shape of the backend instances response (06-Backend/TorrServer LAN Discovery). */
export interface InstancesResponse {
  instances?: Array<{
    instanceName?: string;
    host?: string;
    port?: number;
    httpsPort?: string;
    version?: string;
    path?: string;
    status?: string;
  }>;
}

/** Minimal fetch surface so tests inject a fake; production passes global fetch. */
export type InstancesFetcher = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

export interface BackendInstancesOptions {
  /**
   * Backend origin (omp.config.v1 backendUrl); trailing slashes are trimmed.
   * A getter form resolves at request time (Greptile PR #85 F12: the mobile
   * backend URL is user-editable after construction, so a snapshot string
   * would keep probing the old origin).
   */
  baseUrl: string | (() => string | null | undefined);
  /** Current bearer (session or device token); null/undefined skips the fetch. */
  token: () => string | null | undefined;
  fetcher?: InstancesFetcher;
  /**
   * Hard deadline for the endpoint fetch AND the response-body wait
   * (Greptile PR #79): a stalled backend must not block refresh(), which
   * would leave TorrServerSection busy and disable Add/Remove/Refresh.
   * Mirrors the probe deadline pattern (discovery/probe.ts); default 3000 ms.
   */
  timeoutMs?: number;
  logger?: Logger;
}

const SCOPE = 'torrserver.discovery.backend';

export const DEFAULT_BACKEND_TIMEOUT_MS = 3000;

/** Races `work` against a deadline; the timer is always cleared. */
async function withDeadline<T>(work: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(message));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Abort handle for the in-flight endpoint fetch. The platform abort-
 * controller global is Chrome 66+ (absent on the webOS 4.0 TV - live
 * finding, ADR-033 slice task 5), and Chromium 53 fetch ignores `signal`
 * entirely, so a flag-based controller keeps the stop() semantics
 * (in-flight fetch gets marked; its results are discarded) without the
 * missing global.
 */
export interface ProviderAbortController {
  readonly signal: AbortSignal;
  abort(): void;
}

function createProviderAbortController(): ProviderAbortController {
  const state = { aborted: false };
  return {
    signal: state as unknown as AbortSignal,
    abort: () => {
      state.aborted = true;
    },
  };
}

/** String form trims once at construction; getter form trims per call. */
function normalizeBaseUrl(
  source: string | (() => string | null | undefined),
): () => string {
  if (typeof source === 'function') {
    return () => {
      const value = source();
      return typeof value === 'string' ? value.replace(/\/+$/, '') : '';
    };
  }
  const trimmed = source.replace(/\/+$/, '');
  return () => trimmed;
}

export class BackendInstancesProvider implements DiscoveryProvider {
  readonly #getBaseUrl: () => string;
  readonly #token: () => string | null | undefined;
  readonly #fetcher: InstancesFetcher;
  readonly #timeoutMs: number;
  readonly #logger: Logger;
  #controller: ProviderAbortController | null = null;

  constructor(options: BackendInstancesOptions) {
    this.#getBaseUrl = normalizeBaseUrl(options.baseUrl);
    this.#token = options.token;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_BACKEND_TIMEOUT_MS;
    this.#fetcher =
      options.fetcher ??
      ((url, init) =>
        // Never forward the flag-based abort handle to native fetch: modern
        // engines WebIDL-validate RequestInit.signal and throw a TypeError
        // for a non-AbortSignal value (review MAJOR-1); Chromium 53 ignores
        // the member entirely (abort support is Chrome 66+). stop()
        // semantics live in the flag (controller.signal.aborted, checked in
        // the catch path below); an in-flight default-fetch call simply runs
        // to completion and its announcements land in the next refresh
        // drain. Real abort on modern platforms would require the platform
        // controller global (Chrome 66+), which the Chromium 53 guard pins
        // out of shipped module code - accepted degradation, documented.
        fetch(url, { headers: init && init.headers }) as Promise<{
          ok: boolean;
          status: number;
          json: () => Promise<unknown>;
        }>);
    this.#logger = options.logger ?? NOOP_LOGGER;
  }

  async start(onFound: (c: DiscoveredInstance) => void): Promise<void> {
    const token = this.#token();
    if (!token) {
      // Not logged in / no device token: the endpoint would 401 anyway.
      this.#logger.debug(SCOPE, 'backend instances: no bearer token, skipping');
      return;
    }
    this.#controller = createProviderAbortController();
    const controller = this.#controller;
    const baseUrl = this.#getBaseUrl();
    try {
      // Both the fetch and the body wait are deadline-bounded so an
      // unavailable backend cannot stall refresh() (Greptile PR #79).
      const res = await withDeadline(
        this.#fetcher(`${baseUrl}/v1/torrserver/instances`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: controller.signal,
        }),
        this.#timeoutMs,
        'backend instances fetch timed out',
      );
      if (!res.ok) {
        this.#logger.warn(SCOPE, 'backend instances: endpoint unavailable', {
          status: res.status,
        });
        return;
      }
      const body = (await withDeadline(
        res.json(),
        this.#timeoutMs,
        'backend instances body timed out',
      )) as InstancesResponse;
      // Late success responses are discarded too, not just failed ones
      // (CodeRabbit PR #79): stop() sets the flag while the body wait is in
      // flight, and a stale-but-reachable instance must not enter the next
      // refresh drain. This meets the ProviderAbortController contract
      // ("its results are discarded") on the success path as well.
      if (controller.signal.aborted) {
        this.#logger.debug(SCOPE, 'backend instances: late response discarded');
        return;
      }
      for (const item of body.instances ?? []) {
        const candidate = toCandidate(item);
        if (candidate) onFound(candidate);
      }
    } catch (err) {
      if (controller.signal.aborted) {
        this.#logger.debug(SCOPE, 'backend instances: fetch aborted');
        return;
      }
      this.#logger.warn(SCOPE, 'backend instances: fetch failed', {
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async stop(): Promise<void> {
    this.#controller?.abort();
    this.#controller = null;
  }
}

/** Maps one endpoint entry; malformed entries (no host, port out of range) drop. */
function toCandidate(item: NonNullable<InstancesResponse['instances']>[number]): DiscoveredInstance | null {
  if (typeof item.host !== 'string' || item.host.trim() === '') return null;
  if (typeof item.port !== 'number' || !Number.isInteger(item.port) || item.port < 1 || item.port > 65535) {
    return null;
  }
  const txt: DiscoveredInstance['txt'] = {};
  if (item.version !== undefined) txt.version = item.version;
  if (item.path !== undefined) txt.path = item.path;
  if (item.httpsPort !== undefined) txt.httpsPort = item.httpsPort;
  return {
    instanceName: item.instanceName ?? 'TorrServer',
    host: item.host,
    port: item.port,
    https: item.httpsPort !== undefined,
    txt,
    source: 'mdns',
  };
}