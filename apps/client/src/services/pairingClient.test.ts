// Pairing transport unit tests (re-pairing slice): the XHR client over the
// ADR-021 endpoints. Chromium 53 baseline: promise .then chains, no
// async/await, no optional chaining, no nullish coalescing, no object
// spread — explicit .then/.catch only.
// The XHR is faked: a scripted queue of programmed responses per request.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPairingClient } from './pairingClient';

interface FakeXhr {
  method: string;
  url: string;
  body: string | null;
  headers: Record<string, string>;
  status: number;
  responseText: string;
  aborted: boolean;
}

type FakeResponder = (req: FakeXhr) => void;

/** Scripted XMLHttpRequest: records the send, then replays the responder. */
function makeXhrFactory(
  log: FakeXhr[],
  responders: FakeResponder[],
): () => XMLHttpRequest {
  let index = 0;
  return function (): XMLHttpRequest {
    const xhr = {
      method: '',
      url: '',
      body: null as string | null,
      headers: {} as Record<string, string>,
      status: 0,
      responseText: '',
      aborted: false,
      readyState: 4,
      onreadystatechange: null as
        | ((this: XMLHttpRequest, ev?: unknown) => unknown)
        | null,
      setRequestHeader(k: string, v: string): void {
        this.headers[k] = v;
      },
      open(m: string, u: string): void {
        this.method = m;
        this.url = u;
      },
      send(body?: string | null): void {
        this.body = body === undefined ? null : body;
        log.push(this);
        // Overflow reuses the LAST responder: stateless 200s (pending polls).
        const respond = responders[Math.min(index, responders.length - 1)];
        index += 1;
        if (respond !== undefined) {
          respond(this);
        }
        const cb = this.onreadystatechange;
        if (cb !== undefined) {
          (cb as ((ev?: unknown) => unknown)).call(undefined);
        }
      },
      abort(): void {
        this.aborted = true;
      },
    };
    return xhr as unknown as XMLHttpRequest;
  };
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
  let requests: FakeXhr[];
  let responders: FakeResponder[];
  let client: ReturnType<typeof createPairingClient>;

  beforeEach(() => {
    requests = [];
    responders = [];
    client = createPairingClient({
      baseUrl: () => 'http://localhost:8080',
      getToken: () => 'sess-token',
      xhrFactory: makeXhrFactory(requests, responders),
      now: () => 1000,
    });
  });

  afterEach(() => {
    responders.length = 0;
  });

  it('start posts device fields and parses the pairing payload', () => {
    responders.push((req) => {
      req.status = 200;
      req.responseText = JSON.stringify(START_BODY);
    });
    return client
      .start({ deviceName: 'OMP tv', platform: 'tv', appVersion: '0.1.0' })
      .then((res) => {
        expect(res.pairingId).toBe('p-1');
        expect(res.userCode).toBe('123456');
        expect(res.pollSecret).toBe('sec-1');
        const req = requests[requests.length - 1]!;
        expect(req.method).toBe('POST');
        expect(req.url).toBe('http://localhost:8080/v1/pairing/start');
        expect(JSON.parse(req.body as string)).toEqual({
          deviceName: 'OMP tv',
          platform: 'tv',
          appVersion: '0.1.0',
        });
      });
  });

  it('start rejects with the wire code on 4xx (no internal details)', () => {
    responders.push((req) => {
      req.status = 429;
      req.responseText = JSON.stringify({ error: 'rate_limited' });
    });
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
    responders.push((req) => {
      req.status = 200;
      req.responseText = JSON.stringify({ status: 'pending' });
    });
    return client.poll('p-1', 'sec-1').then((res) => {
      expect(res.status).toBe('pending');
      const req = requests[requests.length - 1]!;
      expect(req.method).toBe('GET');
      expect(req.url).toBe('http://localhost:8080/v1/pairing/p-1');
      expect(req.headers['X-Pairing-Secret']).toBe('sec-1');
    });
  });

  it('poll parses the approved payload with the device token', () => {
    responders.push((req) => {
      req.status = 200;
      req.responseText = JSON.stringify(APPROVED_POLL);
    });
    return client.poll('p-1', 'sec-1').then((res) => {
      expect(res.status).toBe('approved');
      expect(res.deviceToken).toBe('dt-1');
      expect(res.accountId).toBe('acc-1');
    });
  });

  it('preview returns PreviewResult on 200 and a rejected result body as data', () => {
    responders.push((req) => {
      req.status = 200;
      req.responseText = JSON.stringify({
        pairingId: 'p-9',
        deviceName: 'LG TV',
        platform: 'tv',
        expiresAt: '2026-12-23T12:05:00Z',
      });
    });
    responders.push((req) => {
      req.status = 200;
      req.responseText = JSON.stringify({
        status: 'rejected',
        code: 'pairing_code_invalid',
      });
    });
    return client
      .preview('123456')
      .then((first) => {
        expect(first).toMatchObject({ pairingId: 'p-9', deviceName: 'LG TV' });
        const req = requests[requests.length - 1]!;
        expect(req.url).toContain('/v1/pairing/preview?userCode=123456');
        expect(req.headers['Authorization']).toBe('Bearer sess-token');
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
    responders.push((req) => {
      req.status = 200;
      req.responseText = JSON.stringify({ status: 'approved', deviceId: 'd-1' });
    });
    return client.approve('p-1', 'prof-1').then((res) => {
      expect(res.deviceId).toBe('d-1');
      const req = requests[requests.length - 1]!;
      expect(req.method).toBe('POST');
      expect(req.url).toBe('http://localhost:8080/v1/pairing/approve');
      expect(JSON.parse(req.body as string)).toEqual({
        pairingId: 'p-1',
        profileId: 'prof-1',
        sourceUrl: '',
      });
      expect(req.headers['Authorization']).toBe('Bearer sess-token');
    });
  });

  it('cancel posts the poll secret and resolves on success', () => {
    responders.push((req) => {
      req.status = 204;
      req.responseText = '';
    });
    return client.cancel('p-1', 'sec-1').then(() => {
      const req = requests[requests.length - 1]!;
      expect(req.method).toBe('POST');
      expect(req.url).toBe('http://localhost:8080/v1/pairing/p-1/cancel');
      expect(JSON.parse(req.body as string)).toEqual({ pollSecret: 'sec-1' });
    });
  });

  describe('pollLoop', () => {
    let timers: Array<{ at: number; fn: () => void }>;
    let nowMs: number;

    beforeEach(() => {
      timers = [];
      nowMs = 1000;
      // Re-create the client with a scripted clock + timers: the loop
      // schedules setTimeout(1500) between polls and stops at 300000.
      client = createPairingClient({
        baseUrl: () => 'http://localhost:8080',
        getToken: () => 'sess-token',
        xhrFactory: makeXhrFactory(requests, responders),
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

    it('stops on approved and reports the token payload', () => {
      responders.push((req) => {
        req.status = 200;
        req.responseText = JSON.stringify({ status: 'pending' });
      });
      responders.push((req) => {
        req.status = 200;
        req.responseText = JSON.stringify(APPROVED_POLL);
      });
      const loopPromise = client
        .pollLoop('p-1', 'sec-1', { intervalMs: 1500, timeoutMs: 300000 });
      // Round 1 ran synchronously (pending); the scheduled round 2 fires
      // after the microtask chain settles scheduleNext — flush a macrotask
      // first, then advance the scripted clock.
      return new Promise(function (res) {
        setTimeout(res, 0);
      })
        .then(function () {
          advance(1000 + 1500);
          return loopPromise;
        })
        .then((res) => {
          if (res.outcome !== 'approved') {
            throw new Error('expected approved outcome, got ' + res.outcome);
          }
          expect(res.token).toBe('dt-1');
          expect(requests.length).toBe(2);
        });
    });

    it('reports expired when the poll says so', () => {
      responders.push((req) => {
        req.status = 200;
        req.responseText = JSON.stringify({ status: 'expired' });
      });
      return client
        .pollLoop('p-1', 'sec-1', { intervalMs: 1500, timeoutMs: 300000 })
        .then((res) => {
          expect(res.outcome).toBe('expired');
          expect(requests.length).toBe(1);
        });
    });

    it('keeps polling pending until the timeout fires', () => {
      responders.push((req) => {
        req.status = 200;
        req.responseText = JSON.stringify({ status: 'pending' });
      });
      // One responder handles every poll (the fake ignores index overflow).
      const loopPromise = client
        .pollLoop('p-1', 'sec-1', { intervalMs: 1500, timeoutMs: 5000 })
        .then((res) => {
          expect(res.outcome).toBe('timeout');
          return null;
        });
      // Drive the scripted clock past the deadline.
      advance(1000 + 1500);
      advance(1000 + 3000);
      advance(1000 + 4500);
      advance(1000 + 6000);
      return loopPromise;
    });

    it('stops immediately when isCancelled turns true', () => {
      responders.push((req) => {
        req.status = 200;
        req.responseText = JSON.stringify({ status: 'pending' });
      });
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
      responders.push((req) => {
        req.status = 404;
        req.responseText = JSON.stringify({ error: 'pairing_not_found' });
      });
      return client
        .pollLoop('p-1', 'sec-VERY-SECRET', { intervalMs: 1500, timeoutMs: 300000 })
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
  });
});
