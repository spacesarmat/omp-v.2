// parsersSearch service tests (mobile parsers-search task 1). Pure fetchFn-seam
// tests (same pattern as billing.test.ts): scripted Response objects, real
// state assertions, no mocks of the unit under test.

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ParserEntry } from './billing';
import {
  defaultSortKey,
  filterResultsByQuality,
  filterResultsBySeason,
  isBlankQuery,
  MAX_RESULTS_PER_PARSER,
  searchParsers,
  sortResults,
  type TorrentResult,
} from './parsersSearch';
import { ULOV_LIVE_RESULTS } from './__fixtures__/ulovLiveResults';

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

/** Scripted responses consumed in call order (parsers are searched in
 * registry order, so call order is deterministic). */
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

/** Fetch that never resolves but honours the AbortSignal (timeout test). */
function createHangingFetch(onCall?: (url: string) => void) {
  const calls: FetchCall[] = [];
  const fetchFn = ((_input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(_input), init });
    onCall?.(String(_input));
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

const ULOV: ParserEntry = {
  id: 'ulov',
  kind: 'ulov',
  name: 'Ulov',
  publicBaseUrl: 'http://192.168.1.191:8088/v1/parsers/ulov',
  enabled: true,
  status: 'healthy',
};
const JACKETT: ParserEntry = {
  id: 'jackett',
  kind: 'jackett',
  name: 'Jackett',
  publicBaseUrl: 'http://192.168.1.191:8088/v1/parsers/jackett',
  enabled: true,
  status: 'unknown',
};
const DISABLED: ParserEntry = { ...JACKETT, id: 'off', name: 'Off', enabled: false };

/** Full Jackett-compatible record (spec §3: Title, Link, Details, Size,
 * Seeders, Peers, PublicationDate, Indexer). */
const FULL_RECORD = {
  Title: 'Ubuntu 24.04 Live ISO',
  Link: 'magnet:?xt=urn:btih:abc123def456',
  Details: 'https://tracker.example/details/abc123def456',
  Size: '1.5 GB',
  Seeders: 42,
  Peers: 7,
  PublicationDate: '2026-12-01T10:00:00Z',
  Indexer: 'ExampleIndexer',
};

function resultFixture(overrides: Partial<TorrentResult> = {}): TorrentResult {
  return {
    id: 'ulov:ExampleIndexer:abc',
    parserId: 'ulov',
    parserName: 'Ulov',
    title: 'Ubuntu 24.04 Live ISO',
    magnet: 'magnet:?xt=urn:btih:abc123def456',
    canDownload: true,
    sizeBytes: null,
    sizeLabel: '1.5 GB',
    seeds: 42,
    peers: 7,
    date: '2026-12-01T10:00:00Z',
    indexer: 'ExampleIndexer',
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('WatchSheet title filters (design pass 2026-12-29)', () => {
  const titles = [
    'Гарри Поттер S01E01 1080p WEB-DL',
    'Гарри Поттер (1 сезон) 2160p HDR',
    'Harry Potter Season 2 720p',
    'Гарри Поттер 4K 1080p',
    'Гарри Поттер без тегов',
  ];
  const results = titles.map((title, i) => resultFixture({ id: 'r' + String(i), title }));

  it('filters by season number (S01 / «1 сезон» / Season 2), keeping order', () => {
    expect(filterResultsBySeason(results, null)).toBe(results);
    expect(filterResultsBySeason(results, 1).map((r) => r.title)).toEqual([
      titles[0],
      titles[1],
    ]);
    expect(filterResultsBySeason(results, 2).map((r) => r.title)).toEqual([titles[2]]);
    // S01 must not match season 1 beyond one digit or another number prefix.
    expect(filterResultsBySeason(results, 3)).toEqual([]);
    expect(
      filterResultsBySeason([resultFixture({ title: 'Show S010 1080p' }), resultFixture({ title: 'Show S10' })], 1),
    ).toHaveLength(0);
  });

  it('keeps season packs whose range contains the selected season (CodeRabbit PR #95)', () => {
    const packs = [
      resultFixture({ title: 'Show S01-S03 1080p' }),
      resultFixture({ title: 'Show 1-3 сезон 1080p' }),
      resultFixture({ title: 'Show S01E01-E10 1080p' }),
    ];
    expect(filterResultsBySeason(packs, 2).map((r) => r.title)).toEqual([
      packs[0]?.title,
      packs[1]?.title,
    ]);
    expect(filterResultsBySeason(packs, 1).map((r) => r.title)).toEqual([
      packs[0]?.title,
      packs[1]?.title,
      packs[2]?.title,
    ]);
    expect(filterResultsBySeason(packs, 4)).toEqual([]);
    // A quality tag after a dash is not a season range (Greptile PR #95).
    const quality = [
      resultFixture({ title: 'Show S01 - 1080p WEB-DL' }),
      resultFixture({ title: 'Show Season 1 - 1080p WEB-DL' }),
      resultFixture({ title: 'Show сезон 1 - 1080p' }),
    ];
    expect(filterResultsBySeason(quality, 2)).toEqual([]);
    expect(filterResultsBySeason(quality, 1).map((r) => r.title)).toEqual(
      quality.map((r) => r.title),
    );
  });

  it('filters by quality (4K matches 2160p/4K/UHD), keeping order', () => {
    expect(filterResultsByQuality(results, null)).toBe(results);
    expect(filterResultsByQuality(results, '2160p').map((r) => r.title)).toEqual([
      titles[1],
      titles[3],
    ]);
    expect(filterResultsByQuality(results, '1080p').map((r) => r.title)).toEqual([
      titles[0],
      titles[3],
    ]);
    expect(filterResultsByQuality(results, '720p').map((r) => r.title)).toEqual([titles[2]]);
    expect(filterResultsByQuality(results, '480p')).toEqual([]);
  });
});

describe('searchParsers', () => {
  it('queries enabled parsers at the Jackett results endpoint and normalizes a full record', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { calls, fetchFn } = createFetchSpy([
      jsonResponse(200, { Results: [FULL_RECORD], jacred: true }),
    ]);
    const outcome = await searchParsers({
      query: 'ubuntu 24.04',
      parsers: [ULOV],
      fetchFn,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(
      `${ULOV.publicBaseUrl}/api/v2.0/indexers/all/results?query=ubuntu%2024.04`,
    );
    expect(calls[0]?.init?.headers).toMatchObject({
      Accept: 'application/json',
    });
    expect(outcome.failedParsers).toEqual([]);
    expect(outcome.results).toHaveLength(1);
    const result = outcome.results[0];
    expect(result).not.toBeNull();
    expect(result).toMatchObject({
      parserId: 'ulov',
      parserName: 'Ulov',
      title: 'Ubuntu 24.04 Live ISO',
      magnet: 'magnet:?xt=urn:btih:abc123def456',
      canDownload: true,
      sizeBytes: null,
      sizeLabel: '1.5 GB',
      seeds: 42,
      peers: 7,
      date: '2026-12-01T10:00:00Z',
      indexer: 'ExampleIndexer',
    });
    // id = parserId:indexer:hash-ish suffix (deterministic, no raw magnet).
    expect(result?.id.startsWith('ulov:ExampleIndexer:')).toBe(true);
    expect(result?.id).not.toContain('abc123def456');
    expect(warn).not.toHaveBeenCalled();
  });

  it('a non-magnet Link (http://...torrent) yields magnet null and canDownload false', async () => {
    const { fetchFn } = createFetchSpy([
      jsonResponse(200, {
        Results: [{ ...FULL_RECORD, Link: 'https://tracker.example/dl/abc.torrent' }],
      }),
    ]);
    const outcome = await searchParsers({ query: 'x', parsers: [ULOV], fetchFn });
    expect(outcome.failedParsers).toEqual([]);
    expect(outcome.results).toHaveLength(1);
    expect(outcome.results[0]?.magnet).toBeNull();
    expect(outcome.results[0]?.canDownload).toBe(false);
  });

  it('a non-magnet Link does not mask a MagnetUri magnet (CodeRabbit PR #91)', async () => {
    const { fetchFn } = createFetchSpy([
      jsonResponse(200, {
        Results: [
          {
            ...FULL_RECORD,
            Link: 'https://tracker.example/dl/abc.torrent',
            MagnetUri: 'magnet:?xt=urn:btih:ulovalias',
          },
        ],
      }),
    ]);
    const outcome = await searchParsers({ query: 'x', parsers: [ULOV], fetchFn });
    expect(outcome.failedParsers).toEqual([]);
    expect(outcome.results[0]?.magnet).toBe('magnet:?xt=urn:btih:ulovalias');
    expect(outcome.results[0]?.canDownload).toBe(true);
  });

  it('empty Results is not an error', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { fetchFn } = createFetchSpy([jsonResponse(200, { Results: [] })]);
    const outcome = await searchParsers({ query: 'x', parsers: [ULOV], fetchFn });
    expect(outcome.results).toEqual([]);
    expect(outcome.failedParsers).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('missing optional fields degrade to nulls and the entry survives', async () => {
    const { fetchFn } = createFetchSpy([
      jsonResponse(200, {
        Results: [
          {
            Title: 'Only a title',
            // no Link, Size, Seeders, Peers, PublicationDate, Indexer
          },
        ],
      }),
    ]);
    const outcome = await searchParsers({ query: 'x', parsers: [ULOV], fetchFn });
    expect(outcome.failedParsers).toEqual([]);
    expect(outcome.results).toEqual([
      {
        id: expect.stringMatching(/^ulov::0:[a-z0-9]+$/),
        parserId: 'ulov',
        parserName: 'Ulov',
        title: 'Only a title',
        magnet: null,
        canDownload: false,
        sizeBytes: null,
        sizeLabel: null,
        seeds: null,
        peers: null,
        date: null,
        indexer: null,
      },
    ]);
  });

  it('a numeric Size fills sizeBytes and derives a human sizeLabel', async () => {
    const { fetchFn } = createFetchSpy([
      jsonResponse(200, { Results: [{ ...FULL_RECORD, Size: 1610612736 }] }),
    ]);
    const outcome = await searchParsers({ query: 'x', parsers: [ULOV], fetchFn });
    expect(outcome.results[0]?.sizeBytes).toBe(1610612736);
    // 1610612736 = 1.5 * 1024^3 -> "1.5 GB" (one decimal, binary-ish units).
    expect(outcome.results[0]?.sizeLabel).toBe('1.5 GB');
  });

  it('disabled parsers are skipped entirely', async () => {
    const { calls, fetchFn } = createFetchSpy([
      jsonResponse(200, { Results: [] }),
    ]);
    const outcome = await searchParsers({
      query: 'x',
      parsers: [ULOV, DISABLED],
      fetchFn,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toContain('/v1/parsers/ulov/');
    expect(outcome.failedParsers).toEqual([]);
  });

  it('a throwing parser lands in failedParsers while others keep their results', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fetchFn = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/parsers/ulov/')) throw new TypeError('fetch failed');
      return jsonResponse(200, { Results: [FULL_RECORD] });
    }) as unknown as typeof fetch;
    const outcome = await searchParsers({
      query: 'x',
      parsers: [ULOV, JACKETT],
      fetchFn,
    });
    expect(outcome.failedParsers).toEqual(['ulov']);
    expect(outcome.results).toHaveLength(1);
    expect(outcome.results[0]?.parserId).toBe('jackett');
    const logged = warn.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(logged).toContain('[omp] parser search failed:');
    expect(logged).toContain('ulov');
    expect(logged).toContain('TypeError');
    expect(logged).not.toContain('magnet');
  });

  it('a non-2xx parser lands in failedParsers (status tag, body never logged)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { fetchFn } = createFetchSpy([
      jsonResponse(500, { error: 'DO-NOT-LOG' }),
      jsonResponse(200, { Results: [] }),
    ]);
    const outcome = await searchParsers({
      query: 'x',
      parsers: [ULOV, JACKETT],
      fetchFn,
    });
    expect(outcome.failedParsers).toEqual(['ulov']);
    expect(outcome.results).toEqual([]);
    const logged = warn.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(logged).toContain('[omp] parser search failed:');
    expect(logged).toContain('ulov');
    expect(logged).toContain('500');
    expect(logged).not.toContain('DO-NOT-LOG');
  });

  it('a hanging fetch hits the AbortController timeout and lands in failedParsers', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { fetchFn } = createHangingFetch();
    const outcome = await searchParsers({
      query: 'x',
      parsers: [ULOV],
      fetchFn,
      timeoutMs: 10,
    });
    expect(outcome.results).toEqual([]);
    expect(outcome.failedParsers).toEqual(['ulov']);
    const logged = warn.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(logged).toContain('[omp] parser search failed:');
    expect(logged).toContain('AbortError');
  });

  it('a malformed 200 body lands in failedParsers with the fixed BAD_RESPONSE tag', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { fetchFn } = createFetchSpy([jsonResponse(200, { Results: 'DO-NOT-LOG' })]);
    const outcome = await searchParsers({ query: 'x', parsers: [ULOV], fetchFn });
    expect(outcome.failedParsers).toEqual(['ulov']);
    const logged = warn.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(logged).toContain('BAD_RESPONSE');
    expect(logged).not.toContain('DO-NOT-LOG');
  });

  it('normalizes a trailing slash in publicBaseUrl before joining the path (CodeRabbit PR #91)', async () => {
    const { calls, fetchFn } = createFetchSpy([
      jsonResponse(200, { Results: [] }),
    ]);
    const outcome = await searchParsers({
      query: 'x',
      parsers: [{ ...ULOV, publicBaseUrl: `${ULOV.publicBaseUrl}/` }],
      fetchFn,
    });
    expect(outcome.failedParsers).toEqual([]);
    expect(calls[0]?.url).toBe(
      `${ULOV.publicBaseUrl}/api/v2.0/indexers/all/results?query=x`,
    );
  });

  it('skips registry entries with an invalid publicBaseUrl without fetching (CodeRabbit PR #91)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { calls, fetchFn } = createFetchSpy([]);
    const outcome = await searchParsers({
      query: 'secret query',
      parsers: [
        { ...ULOV, publicBaseUrl: 'not a url' },
        { ...JACKETT, publicBaseUrl: 'ftp://192.168.1.191/x' },
      ],
      fetchFn,
    });
    // No fetch at all: the query never leaves the device for a spoofed host,
    // and a skipped entry is not a search failure.
    expect(calls).toHaveLength(0);
    expect(outcome.results).toEqual([]);
    expect(outcome.failedParsers).toEqual([]);
    const logged = warn.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(logged).toContain('skipped invalid registry url');
    expect(logged).not.toContain('secret query');
    warn.mockRestore();
  });

  it('caps the kept results per parser against a giant Results array (CodeRabbit PR #91)', async () => {
    const { fetchFn } = createFetchSpy([
      jsonResponse(
        200,
        {
          Results: Array.from({ length: 1000 }, (_unused, i) => ({
            Title: `T${i}`,
            Link: `magnet:?xt=urn:btih:${i}`,
          })),
        },
      ),
    ]);
    const outcome = await searchParsers({ query: 'x', parsers: [ULOV], fetchFn });
    expect(outcome.failedParsers).toEqual([]);
    expect(outcome.results).toHaveLength(MAX_RESULTS_PER_PARSER);
    // The cap keeps the FIRST records (response order), ids stay unique.
    expect(outcome.results[0]?.title).toBe('T0');
    expect(outcome.results[MAX_RESULTS_PER_PARSER - 1]?.title).toBe(
      `T${MAX_RESULTS_PER_PARSER - 1}`,
    );
  });
});

describe('Ulov live shape (smoke F1/F2)', () => {
  it('maps MagnetUri/PublishDate/Tracker and derives sizeLabel from numeric Size', async () => {
    const { fetchFn } = createFetchSpy([
      jsonResponse(200, { Results: ULOV_LIVE_RESULTS }),
    ]);
    const outcome = await searchParsers({
      query: 'the',
      parsers: [ULOV],
      fetchFn,
    });
    expect(outcome.failedParsers).toEqual([]);
    expect(outcome.results).toHaveLength(ULOV_LIVE_RESULTS.length);
    const first = outcome.results[0];
    // F1: magnet from MagnetUri (no Link in live Ulov records).
    expect(first?.magnet?.startsWith('magnet:?xt=urn:btih:')).toBe(true);
    expect(first?.canDownload).toBe(true);
    expect(first?.date).toBe('2026-04-14T17:55:47Z'); // PublishDate
    expect(first?.indexer).toBe('bitru'); // Tracker
    expect(first?.sizeBytes).toBe(8922794557);
    expect(first?.sizeLabel).toBe('8.3 GB');
    const third = outcome.results[2];
    expect(third?.sizeLabel).toBe('5.1 GB');
    expect(third?.date).toBe('2026-12-24T17:32:59Z');
  });

  it('duplicate-title records still get distinct ids (React keys stay unique)', async () => {
    const { fetchFn } = createFetchSpy([
      jsonResponse(200, { Results: ULOV_LIVE_RESULTS }),
    ]);
    const outcome = await searchParsers({
      query: 'the',
      parsers: [ULOV],
      fetchFn,
    });
    // Fixture records 0-1 share one Title (live duplicate-title group).
    expect(outcome.results[0]?.title).toBe(outcome.results[1]?.title);
    const ids = outcome.results.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids[0]).not.toBe(ids[1]);
  });

  it('Jackett names win when both shapes are present (Link/PublicationDate/Indexer)', async () => {
    const { fetchFn } = createFetchSpy([
      jsonResponse(200, {
        Results: [
          {
            ...FULL_RECORD,
            MagnetUri: 'magnet:?xt=urn:btih:ulovalias',
            PublishDate: '2026-11-01T00:00:00Z',
            Tracker: 'ulovtracker',
          },
        ],
      }),
    ]);
    const outcome = await searchParsers({ query: 'x', parsers: [ULOV], fetchFn });
    expect(outcome.results[0]?.magnet).toBe('magnet:?xt=urn:btih:abc123def456');
    expect(outcome.results[0]?.date).toBe('2026-12-01T10:00:00Z');
    expect(outcome.results[0]?.indexer).toBe('ExampleIndexer');
  });
});

describe('sortResults', () => {
  it('seeds desc orders by seeds with nulls last', () => {
    const input = [
      resultFixture({ title: 'a', seeds: 1 }),
      resultFixture({ title: 'b', seeds: null }),
      resultFixture({ title: 'c', seeds: 5 }),
    ];
    const sorted = sortResults(input, 'seeds', 'desc');
    expect(sorted.map((r) => r.title)).toEqual(['c', 'a', 'b']);
  });

  it('date desc/asc flips order and keeps nulls last regardless of dir', () => {
    const input = [
      resultFixture({ title: 'old', date: '2026-01-01T00:00:00Z' }),
      resultFixture({ title: 'nodate', date: null }),
      resultFixture({ title: 'new', date: '2026-12-01T00:00:00Z' }),
    ];
    expect(sortResults(input, 'date', 'desc').map((r) => r.title)).toEqual([
      'new',
      'old',
      'nodate',
    ]);
    expect(sortResults(input, 'date', 'asc').map((r) => r.title)).toEqual([
      'old',
      'new',
      'nodate',
    ]);
  });

  it('size asc orders by sizeBytes with nulls last', () => {
    const input = [
      resultFixture({ title: 'big', sizeBytes: 500 }),
      resultFixture({ title: 'nosize', sizeBytes: null }),
      resultFixture({ title: 'small', sizeBytes: 100 }),
    ];
    expect(sortResults(input, 'size', 'asc').map((r) => r.title)).toEqual([
      'small',
      'big',
      'nosize',
    ]);
    expect(sortResults(input, 'size', 'desc').map((r) => r.title)).toEqual([
      'big',
      'small',
      'nosize',
    ]);
  });

  it('peers key sorts and dir flips', () => {
    const input = [
      resultFixture({ title: 'a', peers: 3 }),
      resultFixture({ title: 'b', peers: 9 }),
    ];
    expect(sortResults(input, 'peers', 'asc').map((r) => r.title)).toEqual([
      'a',
      'b',
    ]);
    expect(sortResults(input, 'peers', 'desc').map((r) => r.title)).toEqual([
      'b',
      'a',
    ]);
  });

  it('date sort compares parsed time values across formats and offsets (CodeRabbit PR #91)', () => {
    const input = [
      // Same instant, finer precision: 100 ms later than `plain`.
      resultFixture({ title: 'ms', date: '2026-12-01T00:00:00.100Z' }),
      resultFixture({ title: 'plain', date: '2026-12-01T00:00:00Z' }),
      // +03:00 offset: 02:00Z, genuinely later than both.
      resultFixture({ title: 'offset', date: '2026-12-01T05:00:00+03:00' }),
    ];
    expect(sortResults(input, 'date', 'desc').map((r) => r.title)).toEqual([
      'offset',
      'ms',
      'plain',
    ]);
    expect(sortResults(input, 'date', 'asc').map((r) => r.title)).toEqual([
      'plain',
      'ms',
      'offset',
    ]);
  });

  it('falls back to string compare when a date does not parse', () => {
    const input = [
      resultFixture({ title: 'unparseable', date: 'not a date' }),
      resultFixture({ title: 'dated', date: '2026-01-01T00:00:00Z' }),
    ];
    // '2026-01-01...' < 'not a date' as strings -> desc puts the text first.
    expect(sortResults(input, 'date', 'desc').map((r) => r.title)).toEqual([
      'unparseable',
      'dated',
    ]);
  });

  it('defaultSortKey falls back to seeds when every result is undated (spec §4)', () => {
    const undated = [
      resultFixture({ title: 'a', date: null }),
      resultFixture({ title: 'b', date: null }),
    ];
    expect(defaultSortKey(undated)).toBe('seeds');
    const mixed = [
      resultFixture({ title: 'a', date: null }),
      resultFixture({ title: 'b', date: '2026-01-01T00:00:00Z' }),
    ];
    expect(defaultSortKey(mixed)).toBe('date');
    expect(defaultSortKey([])).toBe('date');
  });

  it('does not mutate the input array', () => {
    const input = [
      resultFixture({ title: 'a', seeds: 1 }),
      resultFixture({ title: 'b', seeds: 5 }),
    ];
    const sorted = sortResults(input, 'seeds', 'desc');
    expect(input.map((r) => r.title)).toEqual(['a', 'b']);
    expect(sorted).not.toBe(input);
  });
});

describe('isBlankQuery', () => {
  it('blank queries are true, real queries are false', () => {
    expect(isBlankQuery('')).toBe(true);
    expect(isBlankQuery('  ')).toBe(true);
    expect(isBlankQuery('\t\n')).toBe(true);
    expect(isBlankQuery('x')).toBe(false);
    expect(isBlankQuery(' ubuntu ')).toBe(false);
  });
});