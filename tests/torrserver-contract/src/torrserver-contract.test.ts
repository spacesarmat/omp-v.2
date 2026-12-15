/**
 * Contract tests against a REAL TorrServer instance (plan task 1.3).
 *
 * These run in the nightly CI job (`.github/workflows/nightly.yml`) and
 * locally per `tests/torrserver-contract/README.md`. They are deliberately
 * NOT part of `pnpm test` (no `test` script in this package) because they
 * require a running TorrServer (`ghcr.io/yourok/torrserver`).
 *
 * Environment: `TORRSERVER_URL` (default `http://127.0.0.1:8090`).
 *
 * Real-server facts pinned by these tests (verified against master,
 * server/web/api/*.go, server/settings/*.go):
 * - `POST /torrents {action:'get'}` returns 404 ONLY for a hash the server
 *   has never seen; it does NOT auto-create torrents. However `GET /stream
 *   ?link=<hash>` DOES create the torrent on demand (streaming accepts a
 *   link), so each concern below uses its own fake infohash to stay
 *   order-independent.
 * - `POST /viewed {action:'set'}` stores the timecode ONLY when the server
 *   setting `TrackTimecode` is enabled (server/settings/viewed.go SetViewed
 *   zeroes it otherwise). The suite enables it via `POST /settings
 *   {action:'set', sets}` (full BTSets object) and restores it afterwards.
 * - `/stream` with an unknown hash holds the connection open (waits for
 *   peers); `/play/{unknown}` answers HTTP 500 immediately. Neither answers
 *   401 — the unauthenticated-media-endpoints risk is pinned below.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { TorrServerApiClient } from '@omp/torrserver';
import { NodeFetchTransport } from './node-transport.js';

const BASE_URL = process.env['TORRSERVER_URL'] ?? 'http://127.0.0.1:8090';
const transport = new NodeFetchTransport();
const client = new TorrServerApiClient({
  transport,
  baseUrl: BASE_URL,
  timeoutMs: 15_000,
  maxRetries: 0,
});

/** Distinct fake infohashes per concern: /stream?link= creates torrents. */
const VIEWED_HASH = 'd'.repeat(40);
const STREAM_HASH = 'e'.repeat(40);
const PLAY_HASH = 'f'.repeat(40);
const GET_HASH = 'a'.repeat(40);

async function serverReady(): Promise<boolean> {
  try {
    const res = await fetch(`${BASE_URL}/echo`, { signal: AbortSignal.timeout(3000) });
    return res.ok;
  } catch {
    return false;
  }
}

beforeAll(async () => {
  if (!(await serverReady())) {
    throw new Error(
      `TorrServer is not reachable at ${BASE_URL}. Start one first, e.g.: ` +
        'docker run --rm -d -p 8090:8090 ghcr.io/yourok/torrserver:latest ' +
        '(see tests/torrserver-contract/README.md)',
    );
  }
});

describe('contract: ping', () => {
  it('GET /echo returns a non-empty version', async () => {
    const status = await client.ping();
    expect(status.version).toMatch(/\S/);
  });
});

describe('contract: settings', () => {
  it('POST /settings {action:"get"} returns a settings object', async () => {
    const settings = await client.getSettings();
    expect(settings).toBeTypeOf('object');
  });
});

describe('contract: torrents list', () => {
  it('POST /torrents {action:"list"} returns an array', async () => {
    const list = await client.listTorrents();
    expect(Array.isArray(list)).toBe(true);
  });
});

describe('contract: viewed set/list round-trip', () => {
  // SetViewed (server/settings/viewed.go) zeroes the timecode unless the
  // server setting TrackTimecode is on. Enable it for the round-trip, then
  // restore the original value (best effort; nightly containers are ephemeral
  // anyway).
  it('setViewed is visible via getViewed with the exact timecode, then removed', async () => {
    const getRes = await transport.request({
      method: 'POST',
      url: `${BASE_URL}/settings`,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'get' }),
    });
    expect(getRes.status).toBe(200);
    const sets = JSON.parse(getRes.body) as Record<string, unknown>;
    const originalTrackTimecode = sets['TrackTimecode'] === true;

    await transport.request({
      method: 'POST',
      url: `${BASE_URL}/settings`,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'set',
        sets: { ...sets, TrackTimecode: true },
      }),
    });
    // The set action restarts internal services; poll /echo until ready.
    let ready = false;
    for (let i = 0; i < 20 && !ready; i += 1) {
      await new Promise((r) => setTimeout(r, 500));
      ready = await serverReady();
    }
    expect(ready).toBe(true);

    try {
      await client.setViewed({ hash: VIEWED_HASH, fileIndex: 1, timecode: 42.5 });
      const list = await client.getViewed();
      const entry = list.find((e) => e.hash === VIEWED_HASH);
      expect(entry).toBeDefined();
      expect(entry?.fileIndex).toBe(1);
      expect(entry?.timecode).toBe(42.5);
    } finally {
      // Cleanup: remove the viewed entry (raw action:'rem' contract) and
      // restore TrackTimecode. Failures here must not mask the test result.
      await transport
        .request({
          method: 'POST',
          url: `${BASE_URL}/viewed`,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'rem', hash: VIEWED_HASH }),
        })
        .catch(() => undefined);
      await transport
        .request({
          method: 'POST',
          url: `${BASE_URL}/settings`,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'set',
            sets: { ...sets, TrackTimecode: originalTrackTimecode },
          }),
        })
        .catch(() => undefined);
    }
  }, 60_000); // settings `set` restarts internal services; allow generous time
});

describe('contract: stream URL', () => {
  it('buildStreamUrl forms the documented /stream link without a request', () => {
    // HTTP 200/206 is NOT required without peers — only URL formation is
    // contractual (plan task 1.3).
    const url = client.buildStreamUrl(STREAM_HASH, 0);
    expect(url).toBe(`${BASE_URL}/stream?link=${STREAM_HASH}&index=0&play=`);
  });
});

describe('contract: unauthenticated media endpoints (documented risk)', () => {
  // TorrServer serves /stream and /play WITHOUT Basic auth by design: any
  // host on the LAN can open a stream from a foreign instance. This is a
  // documented trust-model risk (TorrServer Integration spec, CodeRabbit
  // PR #8) shown to the user on connect — NOT something to "fix" in the
  // client. The tests pin the behavior: these endpoints must not start
  // returning 401 challenges without a server-side change.
  //
  // A timeout is a PASS here: /stream with a link holds the connection open
  // (waiting for peers) — which itself proves no auth challenge was issued.

  it('/stream answers without an auth challenge', async () => {
    try {
      const res = await fetch(client.buildStreamUrl(STREAM_HASH, 0), {
        signal: AbortSignal.timeout(3000),
      });
      expect(res.status).not.toBe(401);
    } catch (error) {
      expect((error as Error).name).toBe('TimeoutError'); // connection held open
    } finally {
      // /stream?link= created this torrent on the server; remove it again.
      await transport
        .request({
          method: 'POST',
          url: `${BASE_URL}/torrents`,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'rem', hash: STREAM_HASH }),
        })
        .catch(() => undefined);
    }
  });

  it('/play answers without an auth challenge', async () => {
    // Unknown hash: TorrServer answers HTTP 500 immediately (no 401).
    try {
      const res = await fetch(`${BASE_URL}/play/${PLAY_HASH}/0`, {
        signal: AbortSignal.timeout(3000),
      });
      expect(res.status).not.toBe(401);
    } catch (error) {
      expect((error as Error).name).toBe('TimeoutError');
    }
  });
});

describe('contract: client behavior against the real server', () => {
  it('getTorrent on an unknown hash -> 404 mapped to NOT_FOUND, hasTorrent=false', async () => {
    // GET_HASH is never streamed or added, so the server answers 404
    // (server/web/api/torrents.go getTorrent: nil -> 404).
    expect(await client.hasTorrent(GET_HASH)).toBe(false);
  });
});