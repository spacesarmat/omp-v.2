// Pairing transport (re-pairing slice): the client side of the ADR-021
// device-code flow over the EXISTING backend endpoints — no backend changes.
// Chromium 53 baseline: promise .then chains only — no async/await, no
// optional chaining, no nullish coalescing, no object spread — and a bare
// XMLHttpRequest (authClient's XHR discipline is the established pattern).
// Secrets hygiene: the poll secret and any device token NEVER appear in
// error messages (fail-safe surface: wire codes only).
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
  | { outcome: 'approved'; token: string; accountId: string; profileId: string }
  | { outcome: 'expired' }
  | { outcome: 'cancelledByUser' }
  | { outcome: 'timeout' };

export interface PairingLoopOptions {
  intervalMs: number;
  timeoutMs: number;
  isCancelled?: () => boolean;
}

export interface PairingClientDeps {
  baseUrl: () => string;
  /** The approving side's SESSION token (preview/approve are session-only;
   *  ADR-021). The TV-side calls (start/poll/cancel) do not use it. */
  getToken: () => string | null;
  xhrFactory: () => XMLHttpRequest;
  now: () => number;
  /** Injectable timers (tests drive a scripted clock); default globals. */
  scheduleTimeout?: (fn: () => void, ms: number) => unknown;
  clearScheduled?: (handle: unknown) => void;
}

interface RequestResult {
  status: number;
  text: string;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (parseError: unknown) {
    void parseError;
    return undefined;
  }
}

/** Extracts the lowercase snake wire code from an error body and builds a
 *  short message. Secrets NEVER enter: the caller passes no secret text. */
function wireError(status: number, text: string): Error {
  const body = parseJson(text);
  let code = '';
  if (
    typeof body === 'object' &&
    body !== null &&
    typeof (body as Record<string, unknown>).error === 'string'
  ) {
    code = (body as Record<string, unknown>).error as string;
  }
  return new Error('pairing: HTTP ' + status + (code ? ' ' + code : ''));
}

export function createPairingClient(deps: PairingClientDeps): {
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
} {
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

  function request(
    method: string,
    path: string,
    body: string | null,
    withToken: boolean,
    extraHeaders: Record<string, string>,
  ): Promise<RequestResult> {
    return new Promise<RequestResult>((resolve, reject) => {
      const xhr = deps.xhrFactory();
      xhr.onreadystatechange = function (): void {
        if (xhr.readyState !== 4) {
          return;
        }
        if (xhr.status === 0) {
          reject(new Error('pairing: network unavailable'));
          return;
        }
        if (xhr.status >= 400) {
          reject(wireError(xhr.status, xhr.responseText));
          return;
        }
        resolve({ status: xhr.status, text: xhr.responseText });
      };
      xhr.open(method, deps.baseUrl() + path);
      if (body !== null) {
        xhr.setRequestHeader('Content-Type', 'application/json');
      }
      if (withToken) {
        const token = deps.getToken();
        if (token !== null) {
          xhr.setRequestHeader('Authorization', 'Bearer ' + token);
        }
      }
      const extraKeys = Object.keys(extraHeaders);
      for (let i = 0; i < extraKeys.length; i += 1) {
        const k = extraKeys[i];
        if (k !== undefined) {
          const v = extraHeaders[k];
          if (v !== undefined) {
            xhr.setRequestHeader(k, v);
          }
        }
      }
      xhr.send(body);
    });
  }

  function postJson(
    path: string,
    payload: Record<string, string>,
    withToken: boolean,
  ): Promise<RequestResult> {
    // Explicit JSON build (no object spread, Chromium 53 rule).
    let json = '{';
    const keys = Object.keys(payload);
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      if (k === undefined) {
        continue;
      }
      json +=
        (i > 0 ? ',' : '') + JSON.stringify(k) + ':' + JSON.stringify(payload[k]);
    }
    json += '}';
    return request('POST', path, json, withToken, {});
  }

  function pollFn(
    pairingId: string,
    pollSecret: string,
  ): Promise<PairingPollResult> {
    return request(
      'GET',
      '/v1/pairing/' + encodeURIComponent(pairingId),
      null,
      false,
      { 'X-Pairing-Secret': pollSecret },
    ).then((res) => {
      const body = parseJson(res.text) as Partial<PairingPollResult>;
      if (
        typeof body !== 'object' ||
        body === null ||
        typeof body.status !== 'string'
      ) {
        throw new Error('pairing: malformed poll response');
      }
      return {
        status: body.status,
        deviceToken:
          typeof body.deviceToken === 'string' ? body.deviceToken : undefined,
        accountId:
          typeof body.accountId === 'string' ? body.accountId : undefined,
        profileId:
          typeof body.profileId === 'string' ? body.profileId : undefined,
        sourceUrl:
          typeof body.sourceUrl === 'string' ? body.sourceUrl : undefined,
      };
    });
  }

  return {
    start(input) {
      return postJson(
        '/v1/pairing/start',
        {
          deviceName: input.deviceName,
          platform: input.platform,
          appVersion: input.appVersion === undefined ? '' : input.appVersion,
        },
        false,
      ).then((res) => {
        const body = parseJson(res.text) as Partial<PairingStartResult>;
        if (
          typeof body !== 'object' ||
          body === null ||
          typeof body.pairingId !== 'string' ||
          typeof body.userCode !== 'string' ||
          typeof body.pollSecret !== 'string'
        ) {
          throw new Error('pairing: malformed start response');
        }
        return {
          pairingId: body.pairingId,
          userCode: body.userCode,
          pollSecret: body.pollSecret,
          expiresAt: typeof body.expiresAt === 'string' ? body.expiresAt : '',
          qrPayload: typeof body.qrPayload === 'string' ? body.qrPayload : '',
        };
      });
    },

    poll: pollFn,

    preview(userCode) {
      return request(
        'GET',
        '/v1/pairing/preview?userCode=' + encodeURIComponent(userCode),
        null,
        true,
        {},
      ).then((res) => {
        const body = parseJson(res.text);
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
        const preview = body as Partial<PairingPreviewResult>;
        if (
          typeof preview !== 'object' ||
          preview === null ||
          typeof preview.pairingId !== 'string'
        ) {
          throw new Error('pairing: malformed preview response');
        }
        return {
          pairingId: preview.pairingId,
          deviceName:
            typeof preview.deviceName === 'string' ? preview.deviceName : '',
          platform:
            typeof preview.platform === 'string' ? preview.platform : '',
          appVersion:
            typeof preview.appVersion === 'string'
              ? preview.appVersion
              : undefined,
          expiresAt:
            typeof preview.expiresAt === 'string' ? preview.expiresAt : '',
        } as PairingPreviewResult;
      });
    },

    approve(pairingId, profileId) {
      return postJson(
        '/v1/pairing/approve',
        { pairingId: pairingId, profileId: profileId, sourceUrl: '' },
        true,
      ).then((res) => {
        const body = parseJson(res.text) as Partial<PairingApproveResult>;
        if (
          typeof body !== 'object' ||
          body === null ||
          typeof body.deviceId !== 'string'
        ) {
          throw new Error('pairing: malformed approve response');
        }
        return { status: String(body.status), deviceId: body.deviceId };
      });
    },

    cancel(pairingId, pollSecret) {
      return postJson(
        '/v1/pairing/' + encodeURIComponent(pairingId) + '/cancel',
        { pollSecret: pollSecret },
        false,
      ).then(() => undefined);
    },

    pollLoop(pairingId, pollSecret, opts) {
      const deadline = deps.now() + opts.timeoutMs;
      let handle: unknown = undefined;
      return new Promise<PairingLoopOutcome>((resolve, reject) => {
        function settle(outcome: PairingLoopOutcome): void {
          if (handle !== undefined) {
            clearScheduled(handle);
            handle = undefined;
          }
          resolve(outcome);
        }
        function scheduleNext(): void {
          if (
            opts.isCancelled !== undefined &&
            opts.isCancelled() === true
          ) {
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
          if (
            opts.isCancelled !== undefined &&
            opts.isCancelled() === true
          ) {
            settle({ outcome: 'cancelledByUser' });
            return;
          }
          if (deps.now() >= deadline) {
            settle({ outcome: 'timeout' });
            return;
          }
          pollFn(pairingId, pollSecret)
            .then((res) => {
              if (res.status === 'approved') {
                settle({
                  outcome: 'approved',
                  token:
                    typeof res.deviceToken === 'string' ? res.deviceToken : '',
                  accountId:
                    typeof res.accountId === 'string' ? res.accountId : '',
                  profileId:
                    typeof res.profileId === 'string' ? res.profileId : '',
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
              reject(pollError);
            });
        }
        round();
      });
    },
  };
}
