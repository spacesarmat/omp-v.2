// Pairing transport (re-pairing slice): the client side of the ADR-021
// device-code flow over the EXISTING backend endpoints — no backend changes.
// Same port architecture as the transport/auth (one prefixed HttpPort for
// ALL backend calls — backend.ts:54-57). Chromium 53 baseline: promise
// .then chains only — no async/await, no optional chaining, no nullish
// coalescing, no object spread.
// Secrets hygiene: the poll secret and any device token NEVER appear in
// error messages (fail-safe surface: wire codes only).
import type { HttpPort } from '@omp/userdata-transport';

export interface PairingStartResult {
  pairingId: string;
  userCode: string;
  pollSecret: string;
  expiresAt: string;
  qrPayload: string;
}

export interface PairingPollResult {
  status: string;
  deviceToken?: string;
  // Server-assigned devices.id of the approved pairing (CodeRabbit PR #79):
  // the TV adopts it for sync identity and self-revocation on sign-out.
  deviceId?: string;
  accountId?: string;
  profileId?: string;
  sourceUrl?: string;
}

export interface PairingPreviewResult {
  pairingId: string;
  deviceName: string;
  platform: string;
  appVersion?: string;
  expiresAt: string;
}

/** Preview answers 200 {status:'rejected', code} for invalid codes — DATA,
 *  not a transport failure (handler.go:786-789). */
export interface PairingPreviewRejected {
  status: 'rejected';
  code: string;
}

export interface PairingApproveResult {
  status: string;
  deviceId: string;
}

export type PairingLoopOutcome =
  | {
      outcome: 'approved';
      token: string;
      accountId: string;
      profileId: string;
      // Server-assigned device id (empty when the backend did not deliver
      // it): sync identity + self-revocation target for the TV session.
      deviceId: string;
    }
  | { outcome: 'expired' }
  | { outcome: 'cancelledByUser' }
  | { outcome: 'timeout' };

export interface PairingLoopOptions {
  intervalMs: number;
  timeoutMs: number;
  isCancelled?: () => boolean;
}

export interface PairingClientDeps {
  port: HttpPort;
  /** The approving side's SESSION token (preview/approve are session-only;
   *  ADR-021). The TV-side calls (start/poll/cancel) do not use it. */
  getToken: () => string | null;
  now: () => number;
  /** Injectable timers (tests drive a scripted clock); default globals. */
  scheduleTimeout?: (fn: () => void, ms: number) => unknown;
  clearScheduled?: (handle: unknown) => void;
}

interface WireBody {
  [key: string]: unknown;
}

function wireError(
  status: number,
  bodyText: string,
  headers: Record<string, string>,
): Error {
  // Wire codes only: the body may carry {error: "rate_limited"} style
  // codes; the poll secret and tokens NEVER enter the message.
  let code = '';
  try {
    const body = JSON.parse(bodyText) as unknown;
    if (
      typeof body === 'object' &&
      body !== null &&
      typeof (body as Record<string, unknown>).error === 'string'
    ) {
      code = (body as Record<string, unknown>).error as string;
    }
  } catch (parseError: unknown) {
    void parseError;
  }
  const base = 'pairing: HTTP ' + status + (code ? ' ' + code : '');
  if (status === 429) {
    const ra = headers['retry-after'];
    const seconds = ra === undefined ? NaN : parseInt(ra, 10);
    const err = new PairingRateLimitedError(
      isNaN(seconds) ? 0 : seconds,
    );
    return err;
  }
  return new Error(base);
}

/** 429 with Retry-After: a dedicated error the poll loop backs off on
 *  (the pairing pollLimiter is 5/min/IP — a 1-2s client poll exhausts it;
 *  ADR-021 rate-limit mitigation requires respecting the budget). */
export class PairingRateLimitedError extends Error {
  retryAfterSeconds: number;
  constructor(retryAfterSeconds: number) {
    super('pairing: HTTP 429 rate_limited');
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** Transport-level failure (network unavailable/timeout/abort): the poll
 *  loop retries these a bounded number of times instead of ending the QR
 *  login on the first blip (live finding 2026-12-25: the E2E server
 *  restart killed the loop and left the TV on a dead QR). */
export class PairingTransientError extends Error {
  constructor(message: string) {
    super(message);
  }
}

function request(
  port: HttpPort,
  method: 'GET' | 'POST',
  path: string,
  body: WireBody | undefined,
  withToken: boolean,
  getToken: () => string | null,
  extraHeaders: Record<string, string>,
): Promise<{ status: number; bodyText: string }> {
  const headers: Record<string, string> = {};
  const extraKeys = Object.keys(extraHeaders);
  for (let i = 0; i < extraKeys.length; i += 1) {
    const k = extraKeys[i];
    if (k !== undefined) {
      const v = extraHeaders[k];
      if (v !== undefined) {
        headers[k] = v;
      }
    }
  }
  if (withToken) {
    const token = getToken();
    if (token !== null) {
      headers['Authorization'] = 'Bearer ' + token;
    }
  }
  return port
    .request({
      method: method,
      path: path,
      body: body,
      headers: headers,
    })
    .then(null, (cause: unknown) => {
      void cause;
      // Tagged transient failure: the poll loop retries these (a server
      // restart / Wi-Fi blip must not kill QR login — live finding
      // 2026-12-25), while HTTP-status errors reject immediately.
      throw new PairingTransientError('pairing: network unavailable');
    })
    .then((res) => {
      if (res.status >= 400) {
        throw wireError(res.status, res.bodyText, res.headers);
      }
      return { status: res.status, bodyText: res.bodyText };
    });
}

export interface PairingClient {
  start: (input: {
    deviceName: string;
    platform: string;
    appVersion?: string;
  }) => Promise<PairingStartResult>;
  poll: (pairingId: string, pollSecret: string) => Promise<PairingPollResult>;
  preview: (
    userCode: string,
  ) => Promise<PairingPreviewResult | PairingPreviewRejected>;
  approve: (
    pairingId: string,
    profileId: string,
  ) => Promise<PairingApproveResult>;
  cancel: (pairingId: string, pollSecret: string) => Promise<void>;
  pollLoop: (
    pairingId: string,
    pollSecret: string,
    opts: PairingLoopOptions,
  ) => Promise<PairingLoopOutcome>;
}

export function createPairingClient(deps: PairingClientDeps): PairingClient {
  const schedule =
    deps.scheduleTimeout !== undefined
      ? deps.scheduleTimeout
      : function (fn: () => void, ms: number): unknown {
          return setTimeout(fn, ms);
        };
  const clearScheduled =
    deps.clearScheduled !== undefined
      ? deps.clearScheduled
      : function (handle: unknown): void {
          clearTimeout(handle as ReturnType<typeof setTimeout>);
        };

  function pollFn(
    pairingId: string,
    pollSecret: string,
  ): Promise<PairingPollResult> {
    return request(
      deps.port,
      'GET',
      '/v1/pairing/' + encodeURIComponent(pairingId),
      undefined,
      false,
      deps.getToken,
      { 'X-Pairing-Secret': pollSecret },
    ).then((res) => {
      let body: unknown;
      try {
        body = JSON.parse(res.bodyText) as unknown;
      } catch (parseError: unknown) {
        void parseError;
        throw new Error('pairing: malformed poll response');
      }
      const parsed = body as Partial<PairingPollResult>;
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        typeof parsed.status !== 'string'
      ) {
        throw new Error('pairing: malformed poll response');
      }
      return {
        status: parsed.status,
        deviceToken:
          typeof parsed.deviceToken === 'string' ? parsed.deviceToken : undefined,
        deviceId:
          typeof parsed.deviceId === 'string' ? parsed.deviceId : undefined,
        accountId:
          typeof parsed.accountId === 'string' ? parsed.accountId : undefined,
        profileId:
          typeof parsed.profileId === 'string' ? parsed.profileId : undefined,
        sourceUrl:
          typeof parsed.sourceUrl === 'string' ? parsed.sourceUrl : undefined,
      };
    });
  }

  return {
    start(input) {
      return request(
        deps.port,
        'POST',
        '/v1/pairing/start',
        {
          deviceName: input.deviceName,
          platform: input.platform,
          appVersion: input.appVersion === undefined ? '' : input.appVersion,
        },
        false,
        deps.getToken,
        {},
      ).then((res) => {
        let body: unknown;
        try {
          body = JSON.parse(res.bodyText) as unknown;
        } catch (parseError: unknown) {
          void parseError;
          throw new Error('pairing: malformed start response');
        }
        const parsed = body as Partial<PairingStartResult>;
        if (
          typeof parsed !== 'object' ||
          parsed === null ||
          typeof parsed.pairingId !== 'string' ||
          typeof parsed.userCode !== 'string' ||
          typeof parsed.pollSecret !== 'string'
        ) {
          throw new Error('pairing: malformed start response');
        }
        return {
          pairingId: parsed.pairingId,
          userCode: parsed.userCode,
          pollSecret: parsed.pollSecret,
          expiresAt:
            typeof parsed.expiresAt === 'string' ? parsed.expiresAt : '',
          qrPayload:
            typeof parsed.qrPayload === 'string' ? parsed.qrPayload : '',
        };
      });
    },

    poll: pollFn,

    preview(userCode) {
      return request(
        deps.port,
        'GET',
        '/v1/pairing/preview?userCode=' + encodeURIComponent(userCode),
        undefined,
        true,
        deps.getToken,
        {},
      ).then((res) => {
        let body: unknown;
        try {
          body = JSON.parse(res.bodyText) as unknown;
        } catch (parseError: unknown) {
          void parseError;
          throw new Error('pairing: malformed preview response');
        }
        if (
          typeof body === 'object' &&
          body !== null &&
          (body as Record<string, unknown>).status === 'rejected'
        ) {
          const code = (body as Record<string, unknown>).code;
          return {
            status: 'rejected',
            code: typeof code === 'string' ? code : 'pairing_code_invalid',
          } as PairingPreviewRejected;
        }
        const parsed = body as Partial<PairingPreviewResult>;
        if (
          typeof parsed !== 'object' ||
          parsed === null ||
          typeof parsed.pairingId !== 'string'
        ) {
          throw new Error('pairing: malformed preview response');
        }
        return {
          pairingId: parsed.pairingId,
          deviceName:
            typeof parsed.deviceName === 'string' ? parsed.deviceName : '',
          platform:
            typeof parsed.platform === 'string' ? parsed.platform : '',
          appVersion:
            typeof parsed.appVersion === 'string'
              ? parsed.appVersion
              : undefined,
          expiresAt:
            typeof parsed.expiresAt === 'string' ? parsed.expiresAt : '',
        } as PairingPreviewResult;
      });
    },

    approve(pairingId, profileId) {
      return request(
        deps.port,
        'POST',
        '/v1/pairing/approve',
        { pairingId: pairingId, profileId: profileId, sourceUrl: '' },
        true,
        deps.getToken,
        {},
      ).then((res) => {
        let body: unknown;
        try {
          body = JSON.parse(res.bodyText) as unknown;
        } catch (parseError: unknown) {
          void parseError;
          throw new Error('pairing: malformed approve response');
        }
        const parsed = body as Partial<PairingApproveResult>;
        if (
          typeof parsed !== 'object' ||
          parsed === null ||
          typeof parsed.deviceId !== 'string'
        ) {
          throw new Error('pairing: malformed approve response');
        }
        return { status: String(parsed.status), deviceId: parsed.deviceId };
      });
    },

    cancel(pairingId, pollSecret) {
      // The backend cancel handler reads the TV credential from the
      // X-Pairing-Secret HEADER and the approving identity from the
      // Authorization header (handler.go:887-889) — a JSON body is ignored
      // (Greptile PR #75). Both callers send their credential: the TV sends
      // the poll secret; the companion's Reject sends the session token
      // (empty secret — the service falls back to the session identity).
      return request(
        deps.port,
        'POST',
        '/v1/pairing/' + encodeURIComponent(pairingId) + '/cancel',
        undefined,
        true,
        deps.getToken,
        { 'X-Pairing-Secret': pollSecret },
      ).then(() => undefined);
    },

    pollLoop(pairingId, pollSecret, opts) {
      const deadline = deps.now() + opts.timeoutMs;
      let handle: unknown = undefined;
      // Consecutive transient failures tolerated before giving up: a server
      // restart / Wi-Fi blip must not kill the QR login for good (live
      // finding 2026-12-25: the E2E server restart ended the loop and the
      // TV sat on a dead QR). 429s back off via Retry-After and do NOT count.
      const MAX_CONSECUTIVE_FAILURES = 5;
      let consecutiveFailures = 0;
      return new Promise<PairingLoopOutcome>((resolve, reject) => {
        function settle(outcome: PairingLoopOutcome): void {
          if (handle !== undefined) {
            clearScheduled(handle);
            handle = undefined;
          }
          resolve(outcome);
        }
        function scheduleNext(): void {
          if (opts.isCancelled !== undefined && opts.isCancelled() === true) {
            settle({ outcome: 'cancelledByUser' });
            return;
          }
          if (deps.now() >= deadline) {
            settle({ outcome: 'timeout' });
            return;
          }
          handle = schedule(function (): void {
            round();
          }, opts.intervalMs);
        }
        function round(): void {
          if (opts.isCancelled !== undefined && opts.isCancelled() === true) {
            settle({ outcome: 'cancelledByUser' });
            return;
          }
          if (deps.now() >= deadline) {
            settle({ outcome: 'timeout' });
            return;
          }
          pollFn(pairingId, pollSecret)
            .then((res) => {
              consecutiveFailures = 0;
              if (res.status === 'approved') {
                settle({
                  outcome: 'approved',
                  token:
                    typeof res.deviceToken === 'string' ? res.deviceToken : '',
                  accountId:
                    typeof res.accountId === 'string' ? res.accountId : '',
                  profileId:
                    typeof res.profileId === 'string' ? res.profileId : '',
                  deviceId:
                    typeof res.deviceId === 'string' ? res.deviceId : '',
                });
                return;
              }
              if (res.status === 'expired') {
                settle({ outcome: 'expired' });
                return;
              }
              if (res.status === 'cancelled') {
                settle({ outcome: 'cancelledByUser' });
                return;
              }
              // pending (или неизвестный статус): следующий раунд.
              scheduleNext();
            })
            .catch((pollError: unknown) => {
              // 429 rate_limited: back off by Retry-After (the pairing poll
              // limiter is 5/min/IP — a 1-2s client poll exhausts it; the
              // ADR-021 flow REQUIRES respecting the budget instead of
              // failing the loop — Greptile/CodeRabbit UAT finding).
              if (
                pollError instanceof PairingRateLimitedError &&
                pollError.retryAfterSeconds > 0
              ) {
                const delayMs = pollError.retryAfterSeconds * 1000;
                handle = schedule(function (): void {
                  round();
                }, delayMs);
                return;
              }
              // Transient failure: retry while the budget lasts.
              if (pollError instanceof PairingTransientError) {
                consecutiveFailures += 1;
                if (consecutiveFailures > MAX_CONSECUTIVE_FAILURES) {
                  reject(pollError);
                  return;
                }
                scheduleNext();
                return;
              }
              reject(pollError);
            });
        }
        round();
      });
    },
  };
}
