import { SelfSignedUntrustedError } from '../errors.js';
import { parseBaseUrl } from '../url.js';
import {
  SecureTransport,
  type HttpTransport,
  type TransportResponse,
} from '../transport.js';
import { isPlausibleEchoVersion, type DiscoveredInstance } from './candidates.js';

/**
 * Candidate probing (plan task 1.5): unauthenticated `GET /echo` against a
 * discovered instance to classify it before it is offered to the user.
 *
 * Security rules:
 * - probes NEVER carry credentials (no Authorization header is sent until the
 *   user explicitly selects an instance — TorrServer Integration spec);
 * - requests go through SecureTransport (URL validation + TLS policy);
 * - every probe is bounded by `timeoutMs`, even if the platform transport
 *   hangs ("не дольше N секунд");
 * - error messages never echo upstream bodies.
 */

export type ProbeResultKind = 'ok' | 'auth_required' | 'self_signed' | 'unreachable';

export interface ProbedCandidate {
  host: string;
  port: number;
  https: boolean;
  result: ProbeResultKind;
  /** Version token from a plausible /echo body, when present. */
  version?: string;
}

/** Platform-independent probing contract (tests and HttpCandidateProber). */
export interface CandidateProber {
  probe(instance: DiscoveredInstance): Promise<ProbedCandidate>;
}

export const DEFAULT_PROBE_TIMEOUT_MS = 3000;
export const DEFAULT_PROBE_CONCURRENCY = 8;

export interface HttpCandidateProberOptions {
  transport: HttpTransport;
  /** Per-probe deadline; default 3000 ms. */
  timeoutMs?: number;
}

function bracketHost(host: string): string {
  return host.includes(':') ? `[${host}]` : host;
}

function classifyResponse(res: TransportResponse): {
  result: ProbeResultKind;
  version?: string;
} {
  // The platform transport reports the negotiated TLS info on the response;
  // unauthenticated probes may legitimately reach self-signed hosts, so a
  // self-signed answer is a positive identification, not a failure.
  if (res.tls?.selfSigned === true) {
    return { result: 'self_signed' };
  }
  if (res.status === 401) {
    return { result: 'auth_required' };
  }
  if (res.status === 200) {
    const version = res.body.trim();
    if (isPlausibleEchoVersion(version)) {
      return { result: 'ok', version };
    }
    // Port 8090 occupied by another application: drop the candidate.
    return { result: 'unreachable' };
  }
  return { result: 'unreachable' };
}

function classifyError(err: unknown): ProbeResultKind {
  if (err instanceof SelfSignedUntrustedError) {
    return 'self_signed';
  }
  // Network failures, timeouts, insecure TLS, invalid URLs, redirect limits
  // and unknown errors all fail closed to "drop this candidate".
  return 'unreachable';
}

/** Probes `GET /echo` with a hard per-request deadline. */
export class HttpCandidateProber implements CandidateProber {
  readonly #transport: HttpTransport;
  readonly #timeoutMs: number;

  constructor(opts: HttpCandidateProberOptions) {
    // SecureTransport with no credentials: URL validation + TLS policy apply,
    // but nothing is ever authenticated.
    this.#transport = new SecureTransport({ transport: opts.transport });
    this.#timeoutMs = opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  }

  async probe(instance: DiscoveredInstance): Promise<ProbedCandidate> {
    const base = {
      host: instance.host,
      port: instance.port,
      https: instance.https,
    };
    try {
      const url = parseBaseUrl(
        `${instance.https ? 'https' : 'http'}://${bracketHost(instance.host)}:${instance.port}`,
      );
      url.pathname = '/echo';
      const res = await this.#dispatch(url.toString());
      return { ...base, ...classifyResponse(res) };
    } catch (err) {
      return { ...base, result: classifyError(err) };
    }
  }

  async #dispatch(url: string): Promise<TransportResponse> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.#transport.request({ method: 'GET', url }),
        new Promise<TransportResponse>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error('probe timed out'));
          }, this.#timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }
}

export interface ProbeAllOptions {
  /** Maximum parallel probes; default 8 (plan task 1.5). */
  concurrency?: number;
}

/**
 * Probes all candidates with bounded parallelism. Input order is preserved;
 * a throwing prober degrades to `unreachable` for that candidate only.
 */
export async function probeAll(
  instances: readonly DiscoveredInstance[],
  prober: CandidateProber,
  opts: ProbeAllOptions = {},
): Promise<ProbedCandidate[]> {
  const concurrency = Math.max(1, opts.concurrency ?? DEFAULT_PROBE_CONCURRENCY);
  const results: ProbedCandidate[] = new Array(instances.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= instances.length) {
        return;
      }
      const instance = instances[index]!;
      try {
        results[index] = await prober.probe(instance);
      } catch {
        results[index] = {
          host: instance.host,
          port: instance.port,
          https: instance.https,
          result: 'unreachable',
        };
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, instances.length) }, () => worker()),
  );
  return results;
}