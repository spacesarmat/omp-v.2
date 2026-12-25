// Pairing transport unit tests (re-pairing slice): the pairing client over
// the ADR-021 endpoints via the project HttpPort (backend.ts:54-57 — ONE
// prefixed port for ALL backend calls). Chromium 53 baseline: promise .then
// chains, no async/await, no optional chaining, no nullish coalescing.
// Secrets hygiene: pollSecret/deviceToken never appear in error messages.
import { beforeEach, describe, expect, it } from 'vitest';
import { createPairingClient } from './pairingClient';
import type { HttpPort, HttpPortResponse } from '@omp/userdata-transport';

interface LoggedRequest {
  method: string;
  path: string;
  body: unknown;
  headers: Record<string, string>;
}

type Responder = (
  req: LoggedRequest,
) => { status: number; bodyText: string; headers?: Record<string, string> };

function makePort(
  log: LoggedRequest[],
  responders: Responder[],
): { port: HttpPort; index: () => number } {
  let index = 0;
  const port: HttpPort = {
    request(req): Promise<HttpPortResponse> {
      log.push({
        method: req.method,
        path: req.path,
        body: req.body,
        headers: req.headers === undefined ? {} : req.headers,
      });
      // Overflow reuses the LAST responder: stateless 200s (pending polls).
      const respond = responders[Math.min(index, responders.length - 1)];
      index += 1;
      if (respond === undefined) {
        return Promise.resolve({
          status: 500,
          bodyText: 'no responder',
          headers: {},
        });
      }
      const res = respond({
        method: req.method,
        path: req.path,
        body: req.body,
        headers: req.headers === undefined ? {} : req.headers,
      });
      return Promise.resolve({
        status: res.status,
        bodyText: res.bodyText,
        headers: res.headers === undefined ? {} : res.headers,
      });
    },
  };
  return { port: port, index: () => index };
}

const START_BODY = {
  pairingId: 'p-1',
  userCode: '123456',
  pollSecret: 'sec-1',
  expiresAt: '2026-12-23T12:00:00Z',
  qrPayload: 'omp://pair?v=1',
};

const APPROVED_POLL = {
  status: 'approved',
  deviceToken: 'dt-1',
  accountId: 'acc-1',
  profileId: 'prof-1',
};

describe('createPairingClient', () => {
  let requests: LoggedRequest[];
  let responders: Responder[];
  let client: ReturnType<typeof createPairingClient>;

  beforeEach(() => {
    requests = [];
    responders = [];
    const made = makePort(requests, responders);
    client = createPairingClient({
      port: made.port,
      getToken: () => 'sess-token',
      now: () => 1000,
    });
  });

  it('start posts device fields and parses the pairing payload', () => {
    responders.push(() => ({
      status: 200,
      bodyText: JSON.stringify(START_BODY),
    }));
    return client
      .start({ deviceName: 'OMP tv', platform: 'tv', appVersion: '0.1.0' })
      .then((res) => {
        expect(res.pairingId).toBe('p-1');
        expect(res.userCode).toBe('123456');
        expect(res.pollSecret).toBe('sec-1');
        const req = requests[requests.length - 1]!;
        expect(req.method).toBe('POST');
        expect(req.path).toBe('/v1/pairing/start');
        expect(req.body).toEqual({
          deviceName: 'OMP tv',
          platform: 'tv',
          appVersion: '0.1.0',
        });
      });
  });

  it('start rejects with the wire code on 4xx (no internal details)', () => {
    responders.push(() => ({
      status: 429,
      bodyText: JSON.stringify({ error: 'rate_limited' }),
    }));
    return client
      .start({ deviceName: 'x', platform: 'tv' })
      .then(
        () => {
          throw new Error('expected rejection');
        },
        (e: Error) => {
          expect(String(e.message)).toContain('rate_limited');
          expect(String(e.message)).not.toContain('sec-1');
        },
      );
  });

  it('poll sends the X-Pairing-Secret header and parses the result', () => {
    responders.push(() => ({
      status: 200,
      bodyText: JSON.stringify({ status: 'pending' }),
    }));
    return client.poll('p-1', 'sec-1').then((res) => {
      expect(res.status).toBe('pending');
      const req = requests[requests.length - 1]!;
      expect(req.method).toBe('GET');
      expect(req.path).toBe('/v1/pairing/p-1');
      expect(req.headers['X-Pairing-Secret']).toBe('sec-1');
    });
  });

  it('poll parses the approved payload with the device token', () => {
    responders.push(() => ({
      status: 200,
      bodyText: JSON.stringify(APPROVED_POLL),
    }));
    return client.poll('p-1', 'sec-1').then((res) => {
      expect(res.status).toBe('approved');
      expect(res.deviceToken).toBe('dt-1');
      expect(res.accountId).toBe('acc-1');
    });
  });

  it('preview returns PreviewResult on 200 and a rejected body as data', () => {
    responders.push(() => ({
      status: 200,
      bodyText: JSON.stringify({
        pairingId: 'p-9',
        deviceName: 'LG TV',
        platform: 'tv',
        expiresAt: '2026-12-23T12:05:00Z',
      }),
    }));
    responders.push(() => ({
      status: 200,
      bodyText: JSON.stringify({
        status: 'rejected',
        code: 'pairing_code_invalid',
      }),
    }));
    return client
      .preview('123456')
      .then((first) => {
        expect(first).toMatchObject({ pairingId: 'p-9', deviceName: 'LG TV' });
        const firstReq = requests[requests.length - 1]!;
        expect(firstReq.path).toBe('/v1/pairing/preview?userCode=123456');
        expect(firstReq.headers['Authorization']).toBe('Bearer sess-token');
        return client.preview('000000');
      })
      .then((second) => {
        expect(second).toEqual({
          status: 'rejected',
          code: 'pairing_code_invalid',
        });
      });
  });

  it('approve posts pairingId and profileId with the session token', () => {
    responders.push(() => ({
      status: 200,
      bodyText: JSON.stringify({ status: 'approved', deviceId: 'd-1' }),
    }));
    return client.approve('p-1', 'prof-1').then((res) => {
      expect(res.deviceId).toBe('d-1');
      const req = requests[requests.length - 1]!;
      expect(req.method).toBe('POST');
      expect(req.path).toBe('/v1/pairing/approve');
      expect(req.body).toEqual({
        pairingId: 'p-1',
        profileId: 'prof-1',
        sourceUrl: '',
      });
      expect(req.headers['Authorization']).toBe('Bearer sess-token');
    });
  });

  it('cancel sends the secret in the X-Pairing-Secret header and the session token', () => {
    responders.push(() => ({ status: 204, bodyText: '' }));
    return client.cancel('p-1', 'sec-1').then(() => {
      const req = requests[requests.length - 1]!;
      expect(req.method).toBe('POST');
      expect(req.path).toBe('/v1/pairing/p-1/cancel');
      // The backend cancel handler reads the credential from the HEADER
      // (handler.go:888-889) and the approving identity from Authorization —
      // a JSON body is ignored (Greptile PR #75).
      expect(req.headers['X-Pairing-Secret']).toBe('sec-1');
      expect(req.headers['Authorization']).toBe('Bearer sess-token');
      expect(req.body).toBeUndefined();
    });
  });

  describe('pollLoop', () => {
    let timers: Array<{ at: number; fn: () => void }>;
    let nowMs: number;

    beforeEach(() => {
      timers = [];
      nowMs = 1000;
      const made = makePort(requests, responders);
      client = createPairingClient({
        port: made.port,
        getToken: () => 'sess-token',
        now: () => nowMs,
        scheduleTimeout: (fn: () => void, ms: number) => {
          timers.push({ at: nowMs + ms, fn: fn });
        },
        clearScheduled: (handle: unknown) => {
          const at = timers.findIndex((t) => t.fn === handle);
          if (at > -1) {
            timers.splice(at, 1);
          }
        },
      });
    });

    function advance(to: number): void {
      nowMs = to;
      const due = timers.filter((t) => t.at <= nowMs);
      for (const t of due) {
        t.fn();
      }
      timers = timers.filter((t) => t.at > nowMs);
    }

    function flush(): Promise<void> {
      return new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
    }

    it('stops on approved and reports the token payload', () => {
      responders.push(() => ({
        status: 200,
        bodyText: JSON.stringify({ status: 'pending' }),
      }));
      responders.push(() => ({
        status: 200,
        bodyText: JSON.stringify(APPROVED_POLL),
      }));
      const loopPromise = client
        .pollLoop('p-1', 'sec-1', { intervalMs: 1500, timeoutMs: 300000 });
      // Round 1 ran synchronously (pending); the scheduled round 2 fires
      // after the microtask chain settles scheduleNext — flush a macro-
      // task first, then advance the scripted clock.
      return flush()
        .then(() => {
          advance(1000 + 1500);
          return loopPromise;
        })
        .then((res) => {
          if (res.outcome !== 'approved') {
            throw new Error('expected approved, got ' + res.outcome);
          }
          expect(res.token).toBe('dt-1');
          expect(requests.length).toBe(2);
        });
    });

    it('reports expired when the poll says so', () => {
      responders.push(() => ({
        status: 200,
        bodyText: JSON.stringify({ status: 'expired' }),
      }));
      return client
        .pollLoop('p-1', 'sec-1', { intervalMs: 1500, timeoutMs: 300000 })
        .then((res) => {
          expect(res.outcome).toBe('expired');
          expect(requests.length).toBe(1);
        });
    });

    it('keeps polling pending until the timeout fires', () => {
      responders.push(() => ({
        status: 200,
        bodyText: JSON.stringify({ status: 'pending' }),
      }));
      const loopPromise = client
        .pollLoop('p-1', 'sec-1', { intervalMs: 1500, timeoutMs: 5000 })
        .then((res) => {
          expect(res.outcome).toBe('timeout');
          return null;
        });
      advance(1000 + 1500);
      advance(1000 + 3000);
      advance(1000 + 4500);
      advance(1000 + 6000);
      return loopPromise;
    });

    it('stops immediately when isCancelled turns true', () => {
      responders.push(() => ({
        status: 200,
        bodyText: JSON.stringify({ status: 'pending' }),
      }));
      let cancelled = false;
      const loopPromise = client
        .pollLoop('p-1', 'sec-1', {
          intervalMs: 1500,
          timeoutMs: 300000,
          isCancelled: () => cancelled,
        })
        .then((res) => {
          expect(res.outcome).toBe('cancelledByUser');
          return null;
        });
      cancelled = true;
      advance(1000 + 1500);
      return loopPromise;
    });

    it('never puts the poll secret into a transport error message', () => {
      responders.push(() => ({
        status: 404,
        bodyText: JSON.stringify({ error: 'pairing_not_found' }),
      }));
      return client
        .pollLoop('p-1', 'sec-VERY-SECRET', {
          intervalMs: 1500,
          timeoutMs: 300000,
        })
        .then(
          () => {
            throw new Error('expected rejection');
          },
          (e: Error) => {
            expect(String(e.message)).toContain('pairing_not_found');
            expect(String(e.message)).not.toContain('sec-VERY-SECRET');
          },
        );
    });

    it('backs off on 429 using Retry-After, then continues to approved', () => {
      responders.push(() => ({
        status: 429,
        bodyText: JSON.stringify({ error: 'rate_limited' }),
        headers: { 'retry-after': '3' },
      }));
      responders.push(() => ({
        status: 200,
        bodyText: JSON.stringify(APPROVED_POLL),
      }));
      const loopPromise = client
        .pollLoop('p-1', 'sec-1', { intervalMs: 1500, timeoutMs: 300000 });
      return flush()
        .then(() => {
          // Round 1 ran synchronously and hit the 429: the backoff timer
          // (retry-after 3s) is scheduled. Advance past it.
          advance(1000 + 3000);
          return flush();
        })
        .then(() => {
          // Round 2 polls again and gets approved.
          advance(1000 + 3000 + 1500);
          return loopPromise;
        })
        .then((res) => {
          if (res.outcome !== 'approved') {
            throw new Error('expected approved, got ' + res.outcome);
          }
          expect(res.token).toBe('dt-1');
          expect(requests.length).toBe(2);
        });
    });

    // Live finding 2026-12-25: the E2E server restart rejected the in-flight
    // poll and the OLD loop ended on it — the TV sat on a dead QR. Transient
    // transport failures must retry within a bounded budget.
    function transientClient(failures: number): {
      client: ReturnType<typeof createPairingClient>;
      calls: () => number;
    } {
      let calls = 0;
      const port: HttpPort = {
        request(): Promise<HttpPortResponse> {
          calls += 1;
          if (calls <= failures) {
            return Promise.reject(new Error('xhr: network error'));
          }
          return Promise.resolve({
            status: 200,
            bodyText: JSON.stringify(APPROVED_POLL),
            headers: {},
          });
        },
      };
      return {
        client: createPairingClient({
          port,
          getToken: () => null,
          now: () => nowMs,
          scheduleTimeout: (fn: () => void, ms: number) => {
            timers.push({ at: nowMs + ms, fn: fn });
          },
          clearScheduled: (handle: unknown) => {
            const at = timers.findIndex((t) => t.fn === handle);
            if (at > -1) {
              timers.splice(at, 1);
            }
          },
        }),
        calls: () => calls,
      };
    }

    it('retries transient transport failures and reaches approved', () => {
      const made = transientClient(2);
      const loopPromise = made.client.pollLoop('p-1', 'sec-1', {
        intervalMs: 1500,
        timeoutMs: 300000,
      });
      return flush()
        .then(() => {
          advance(1000 + 1500);
          return flush();
        })
        .then(() => {
          advance(1000 + 3000);
          return flush();
        })
        .then(() => {
          advance(1000 + 4500);
          return loopPromise;
        })
        .then((res) => {
          if (res.outcome !== 'approved') {
            throw new Error('expected approved, got ' + res.outcome);
          }
          expect(res.token).toBe('dt-1');
          expect(made.calls()).toBe(3);
        });
    });

    it('rejects after the transient retry budget is exhausted', () => {
      const made = transientClient(99);
      const loopPromise = made.client
        .pollLoop('p-1', 'sec-1', { intervalMs: 1500, timeoutMs: 300000 })
        .then(
          () => {
            throw new Error('expected rejection');
          },
          (e: Error) => {
            expect(String(e.message)).toContain('network unavailable');
            // Budget = 5 retries after the initial round => 6 attempts.
            expect(made.calls()).toBe(6);
          },
        );
      // Each round's scheduleNext lands in a microtask AFTER the catch:
      // flush between advances so the next timer exists when fired.
      return flush()
        .then(() => advance(1000 + 1500))
        .then(() => flush())
        .then(() => advance(1000 + 3000))
        .then(() => flush())
        .then(() => advance(1000 + 4500))
        .then(() => flush())
        .then(() => advance(1000 + 6000))
        .then(() => flush())
        .then(() => advance(1000 + 7500))
        .then(() => flush())
        .then(() => loopPromise);
    });
  });
});
