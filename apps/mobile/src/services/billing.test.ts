// Billing client tests (parsers+billing task). Pure fetchFn-seam tests (same
// pattern as backendAuth.test.ts): scripted Response objects, real state
// assertions on the parsed result, no mocks of the unit under test.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { BILLING_BASE_URL, createBillingClient, type ParserEntry } from './billing';

interface FetchCall {
  url: string;
  init?: RequestInit;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function createFetchSpy(
  responses: Array<Response | (() => Promise<Response>)>,
) {
  const calls: FetchCall[] = [];
  const fetchFn = async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    const res = responses.shift();
    if (res === undefined) throw new Error('no scripted response left');
    return typeof res === 'function' ? res() : res;
  };
  return { calls, fetchFn: fetchFn as unknown as typeof fetch };
}

/** Fetch that never resolves but honours the AbortSignal (deadline test,
 * same pattern as parsersSearch.test.ts createHangingFetch). */
function createHangingFetch() {
  const calls: FetchCall[] = [];
  const fetchFn = ((_input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(_input), init });
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (signal === undefined || signal === null) return; // never aborts -> test would hang
      const onAbort = () => {
        const error = new Error('This operation was aborted');
        error.name = 'AbortError';
        reject(error);
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

/** Crate contract fixture (task-billing-crate-report.md §5): camelCase
 * ParserView, epoch-ms timestamps, internalBaseUrl present (mobile drops it). */
const ULVOV = {
  id: 'ulov',
  kind: 'ulov',
  name: 'Ulov',
  internalBaseUrl: 'http://ulov:9117',
  publicBaseUrl: 'http://192.168.1.191:8088/v1/parsers/ulov',
  enabled: true,
  createdAt: 1766700000000,
  updatedAt: 1766700001000,
  status: 'healthy',
};
const JACKETT = {
  id: 'jackett',
  kind: 'jackett',
  name: 'Jackett',
  internalBaseUrl: 'http://jackett:9117',
  publicBaseUrl: 'http://192.168.1.191:8088/v1/parsers/jackett',
  enabled: false,
  createdAt: 1766700000000,
  updatedAt: 1766700001000,
  status: 'unknown',
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('createBillingClient', () => {
  it('GETs the open registry and parses camelCase entries', async () => {
    const { calls, fetchFn } = createFetchSpy([
      jsonResponse(200, { parsers: [ULVOV, JACKETT] }),
    ]);
    const client = createBillingClient(fetchFn);
    const parsers: ParserEntry[] | null = await client.getParsers();

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${BILLING_BASE_URL}/v1/billing/parsers`);
    expect(parsers).toEqual([
      {
        id: 'ulov',
        kind: 'ulov',
        name: 'Ulov',
        publicBaseUrl: 'http://192.168.1.191:8088/v1/parsers/ulov',
        enabled: true,
        status: 'healthy',
        createdAt: 1766700000000,
        updatedAt: 1766700001000,
      },
      {
        id: 'jackett',
        kind: 'jackett',
        name: 'Jackett',
        publicBaseUrl: 'http://192.168.1.191:8088/v1/parsers/jackett',
        enabled: false,
        status: 'unknown',
        createdAt: 1766700000000,
        updatedAt: 1766700001000,
      },
    ]);
    // internalBaseUrl stays server-side (not part of the mobile contract).
    expect(parsers?.every((entry) => !('internalBaseUrl' in entry))).toBe(true);
  });

  it('an empty registry parses to []', async () => {
    const { fetchFn } = createFetchSpy([jsonResponse(200, { parsers: [] })]);
    await expect(createBillingClient(fetchFn).getParsers()).resolves.toEqual([]);
  });

  it('HTTP error degrades to null and never logs the response body', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { fetchFn } = createFetchSpy([
      jsonResponse(500, { error: 'internal', secretMarker: 'DO-NOT-LOG' }),
    ]);
    await expect(createBillingClient(fetchFn).getParsers()).resolves.toBeNull();
    const logged = warn.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(logged).not.toContain('DO-NOT-LOG');
    expect(logged).toContain('500');
  });

  it('network throw degrades to null (code/name tag only)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fetchFn = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    await expect(createBillingClient(fetchFn).getParsers()).resolves.toBeNull();
    const logged = warn.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(logged).toContain('TypeError');
  });

  it('malformed shapes degrade to null', async () => {
    const bodies = [
      { parsers: 'not-an-array' },
      { notParsers: [] },
      'plain string',
      { parsers: [{ ...ULVOV, enabled: 'yes' }] }, // wrong field type
      { parsers: [{ ...ULVOV, publicBaseUrl: '' }] }, // empty required field
      { parsers: [null] },
    ];
    for (const body of bodies) {
      const { fetchFn } = createFetchSpy([jsonResponse(200, body)]);
      await expect(createBillingClient(fetchFn).getParsers()).resolves.toBeNull();
    }
  });

  // CodeRabbit PR #86: a 200 with a malformed shape must stay observable —
  // fixed BAD_RESPONSE tag on both exits, response body NEVER logged.
  it('malformed 200 shapes log the fixed BAD_RESPONSE tag without the body', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const bodies = [
      { parsers: 'DO-NOT-LOG' }, // parsers-check exit
      { parsers: [{ ...ULVOV, enabled: 'DO-NOT-LOG' }] }, // malformed-entry exit
    ];
    try {
      for (const body of bodies) {
        // Isolate this request's warnings: calls left by earlier iterations
        // must never satisfy this iteration's BAD_RESPONSE assertion.
        warn.mockClear();
        const { fetchFn } = createFetchSpy([jsonResponse(200, body)]);
        await expect(createBillingClient(fetchFn).getParsers()).resolves.toBeNull();
        const logged = warn.mock.calls.map((call) => call.join(' ')).join('\n');
        expect(logged).toContain('BAD_RESPONSE');
        expect(logged).not.toContain('DO-NOT-LOG');
      }
    } finally {
      warn.mockRestore();
    }
  });

  it('malformed timestamps are dropped, the entry stays usable', async () => {
    const { fetchFn } = createFetchSpy([
      jsonResponse(200, { parsers: [{ ...ULVOV, createdAt: 'yesterday' }] }),
    ]);
    const parsers = await createBillingClient(fetchFn).getParsers();
    expect(parsers).toHaveLength(1);
    expect(parsers?.[0]?.createdAt).toBeUndefined();
    expect(parsers?.[0]?.id).toBe('ulov');
  });

  // CodeRabbit PR #92 (Minor): the registry request has a deadline - RN fetch
  // has no default timeout, so a connected-but-unresponsive registry used to
  // leave getParsers() pending forever («Смотреть» stuck in «Ищу…»).
  it('a hanging registry fetch hits the deadline and degrades to null', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { calls, fetchFn } = createHangingFetch();
    await expect(
      createBillingClient(fetchFn, 10).getParsers(),
    ).resolves.toBeNull();
    expect(calls).toHaveLength(1);
    // The deadline is wired as a real AbortSignal on the request.
    expect(calls[0]?.init?.signal).toBeDefined();
    const logged = warn.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(logged).toContain('AbortError');
  });

  it('the deadline timer is cleared when the request settles', async () => {
    vi.useFakeTimers();
    try {
      const { fetchFn } = createFetchSpy([jsonResponse(200, { parsers: [] })]);
      await createBillingClient(fetchFn).getParsers();
      // No leaked deadline timer after a successful settle (the finally
      // block is unconditional, so failures clear it too).
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});