import { describe, expect, it } from 'vitest';
import { TorrServerApiClient, mapTorrentStat } from './client.js';
import { TorrServerError } from './errors.js';
import type { HttpTransport, TransportRequest, TransportResponse } from './transport.js';

const HASH = 'a'.repeat(40);

class ScriptedTransport implements HttpTransport {
  readonly calls: TransportRequest[] = [];

  constructor(
    private readonly script: (req: TransportRequest, callIndex: number) => TransportResponse | 'hang',
  ) {}

  async request(req: TransportRequest): Promise<TransportResponse> {
    this.calls.push(req);
    const result = this.script(req, this.calls.length - 1);
    if (result === 'hang') {
      return new Promise<TransportResponse>(() => undefined);
    }
    return result;
  }
}

function res(status: number, body: string, headers: Record<string, string> = {}): TransportResponse {
  return { status, headers, body };
}

function jsonRes(value: unknown, status = 200): TransportResponse {
  return res(status, JSON.stringify(value), { 'content-type': 'application/json' });
}

function textRes(body: string, status = 200): TransportResponse {
  return res(status, body, { 'content-type': 'text/plain' });
}

function makeClient(
  script: (req: TransportRequest, callIndex: number) => TransportResponse | 'hang',
  opts: { credentials?: { user: string; password: string } | null; timeoutMs?: number; maxRetries?: number } = {},
) {
  const transport = new ScriptedTransport(script);
  const client = new TorrServerApiClient({
    transport,
    baseUrl: 'http://127.0.0.1:8090',
    credentials: opts.credentials ?? null,
    timeoutMs: opts.timeoutMs ?? 50,
    maxRetries: opts.maxRetries ?? 2,
  });
  return { client, transport };
}

function expectErrorCode(promise: Promise<unknown>, code: string): Promise<void> {
  return promise.then(
    () => {
      throw new Error('expected rejection');
    },
    (error: unknown) => {
      expect(error).toBeInstanceOf(TorrServerError);
      expect((error as TorrServerError).code).toBe(code);
    },
  );
}

/** A payload shaped exactly like upstream state.TorrentStatus (server/torr/state/state.go). */
const rawStatus = {
  title: 'Big Buck Bunny',
  category: 'cartoon',
  poster: 'http://poster.example/x.jpg',
  timestamp: 1765000000,
  hash: HASH,
  stat: 3,
  stat_string: 'Working',
  loaded_size: 5242880,
  torrent_size: 10485760,
  download_speed: 1024.5,
  upload_speed: 0,
  total_peers: 12,
  connected_seeders: 4,
  bytes_written: 2048,
  bytes_read: 5242880,
  file_stats: [{ id: 0, path: 'movie.mkv', length: 10485760 }],
};

describe('ping', () => {
  it('GET /echo and maps the plain-text version', async () => {
    const { client, transport } = makeClient(() => textRes('3.20\n'));
    const status = await client.ping();
    expect(status).toEqual({ version: '3.20' });
    expect(transport.calls).toHaveLength(1);
    expect(transport.calls[0]?.method).toBe('GET');
    expect(transport.calls[0]?.url).toBe('http://127.0.0.1:8090/echo');
    expect(transport.calls[0]?.body).toBeUndefined();
  });

  it('empty body -> BAD_RESPONSE', async () => {
    const { client } = makeClient(() => textRes(''));
    await expectErrorCode(client.ping(), 'BAD_RESPONSE');
  });

  it('401 -> TorrServerAuthError, never retried', async () => {
    const { client, transport } = makeClient(() => res(401, ''), {
      credentials: { user: 'u', password: 'p' },
    });
    await expect(client.ping()).rejects.toThrow(/401|auth/i);
    expect(transport.calls).toHaveLength(1);
  });
});

describe('getSettings', () => {
  it('POST /settings {action:"get"} and maps only known fields', async () => {
    const { client, transport } = makeClient(() =>
      jsonRes({ friendlyName: 'Living Room', sslPort: 8091, cacheSize: 100, unknownField: 'x' }),
    );
    const settings = await client.getSettings();
    expect(settings).toEqual({ friendlyName: 'Living Room' });
    expect(transport.calls[0]?.method).toBe('POST');
    expect(transport.calls[0]?.url).toBe('http://127.0.0.1:8090/settings');
    expect(JSON.parse(transport.calls[0]?.body ?? '{}')).toEqual({ action: 'get' });
    expect(transport.calls[0]?.headers?.['Content-Type']).toBe('application/json');
  });

  it('non-object response -> BAD_RESPONSE', async () => {
    const { client } = makeClient(() => jsonRes([1, 2]));
    await expectErrorCode(client.getSettings(), 'BAD_RESPONSE');
  });
});

describe('listTorrents', () => {
  it('POST /torrents {action:"list"} and maps every entry', async () => {
    const { client, transport } = makeClient(() => jsonRes([rawStatus]));
    const list = await client.listTorrents();
    expect(list).toHaveLength(1);
    expect(list[0]?.hash).toBe(HASH);
    expect(list[0]?.title).toBe('Big Buck Bunny');
    expect(transport.calls[0]?.method).toBe('POST');
    expect(transport.calls[0]?.url).toBe('http://127.0.0.1:8090/torrents');
    expect(JSON.parse(transport.calls[0]?.body ?? '{}')).toEqual({ action: 'list' });
  });

  it('empty list -> []', async () => {
    const { client } = makeClient(() => jsonRes([]));
    expect(await client.listTorrents()).toEqual([]);
  });

  it('invalid JSON -> BAD_RESPONSE', async () => {
    const { client } = makeClient(() => res(200, '<html>not json</html>'));
    await expectErrorCode(client.listTorrents(), 'BAD_RESPONSE');
  });

  it('non-array payload -> BAD_RESPONSE', async () => {
    const { client } = makeClient(() => jsonRes({ action: 'list' }));
    await expectErrorCode(client.listTorrents(), 'BAD_RESPONSE');
  });
});

describe('getTorrent / hasTorrent', () => {
  it('POST /torrents {action:"get", hash} with a lowercase-normalized hash', async () => {
    const { client, transport } = makeClient(() => jsonRes(rawStatus));
    const info = await client.getTorrent(HASH.toUpperCase());
    expect(info.hash).toBe(HASH);
    expect(JSON.parse(transport.calls[0]?.body ?? '{}')).toEqual({ action: 'get', hash: HASH });
  });

  it('maps TorrentInfo without leaking upstream fields', async () => {
    const { client } = makeClient(() => jsonRes(rawStatus));
    const info = await client.getTorrent(HASH);
    expect(info).toEqual({
      hash: HASH,
      title: 'Big Buck Bunny',
      poster: 'http://poster.example/x.jpg',
      category: 'cartoon',
      sizeBytes: 10485760,
      loadedBytes: 5242880,
      progress: 0.5,
      files: [{ fileIndex: 0, path: 'movie.mkv', sizeBytes: 10485760 }],
      stat: {
        state: 'working',
        downloadSpeedBps: 1024.5,
        uploadSpeedBps: 0,
        totalPeers: 12,
        connectedSeeders: 4,
        bytesRead: 5242880,
        bytesWritten: 2048,
      },
      addedAt: 1765000000,
    });
    expect(Object.keys(info).sort()).toEqual(
      ['hash', 'title', 'poster', 'category', 'sizeBytes', 'loadedBytes', 'progress', 'files', 'stat', 'addedAt'].sort(),
    );
    expect(Object.keys(info.stat ?? {}).sort()).toEqual(
      ['state', 'downloadSpeedBps', 'uploadSpeedBps', 'totalPeers', 'connectedSeeders', 'bytesRead', 'bytesWritten'].sort(),
    );
    expect('stat_string' in info).toBe(false);
  });

  it('omitted upstream fields get safe defaults (no undefined leakage)', async () => {
    const { client } = makeClient(() => jsonRes({ hash: HASH, title: 'x' }));
    const info = await client.getTorrent(HASH);
    expect(info).toEqual({
      hash: HASH,
      title: 'x',
      sizeBytes: 0,
      files: [],
      stat: {
        state: 'added',
        downloadSpeedBps: 0,
        uploadSpeedBps: 0,
        totalPeers: 0,
        connectedSeeders: 0,
        bytesRead: 0,
        bytesWritten: 0,
      },
    });
    expect(info.progress).toBeUndefined();
  });

  it('missing hash in payload -> BAD_RESPONSE', async () => {
    const { client } = makeClient(() => jsonRes({ title: 'x' }));
    await expectErrorCode(client.getTorrent(HASH), 'BAD_RESPONSE');
  });

  it('unknown stat enum -> BAD_RESPONSE (fail closed)', async () => {
    const { client } = makeClient(() => jsonRes({ ...rawStatus, stat: 42 }));
    await expectErrorCode(client.getTorrent(HASH), 'BAD_RESPONSE');
  });

  it('404 -> NOT_FOUND error', async () => {
    const { client } = makeClient(() => res(404, ''));
    await expectErrorCode(client.getTorrent(HASH), 'NOT_FOUND');
  });

  it('hasTorrent: true on 200, false on 404 without throwing, 404 not retried', async () => {
    const ok = makeClient(() => jsonRes(rawStatus));
    expect(await ok.client.hasTorrent(HASH)).toBe(true);
    expect(ok.transport.calls).toHaveLength(1);

    const missing = makeClient(() => res(404, ''));
    expect(await missing.client.hasTorrent(HASH)).toBe(false);
    expect(missing.transport.calls).toHaveLength(1);
  });

  it('hasTorrent: transport failures still throw', async () => {
    const { client } = makeClient(() => res(500, ''));
    await expectErrorCode(client.hasTorrent(HASH), 'SERVER_ERROR');
  });
});

describe('addTorrent', () => {
  it('POST /torrents {action:"add", link, ...} and maps the returned status', async () => {
    const { client, transport } = makeClient(() => jsonRes(rawStatus));
    const info = await client.addTorrent({
      link: 'magnet:?xt=urn:btih:' + HASH,
      title: 't',
      poster: 'p',
      category: 'c',
    });
    expect(info.hash).toBe(HASH);
    expect(JSON.parse(transport.calls[0]?.body ?? '{}')).toEqual({
      action: 'add',
      link: 'magnet:?xt=urn:btih:' + HASH,
      title: 't',
      poster: 'p',
      category: 'c',
    });
    expect('save_to_db' in JSON.parse(transport.calls[0]?.body ?? '{}')).toBe(false);
  });

  it('link only -> minimal body', async () => {
    const { client, transport } = makeClient(() => jsonRes(rawStatus));
    await client.addTorrent({ link: 'magnet:?xt=urn:btih:' + HASH });
    expect(JSON.parse(transport.calls[0]?.body ?? '{}')).toEqual({
      action: 'add',
      link: 'magnet:?xt=urn:btih:' + HASH,
    });
  });

  it('file without link -> BAD_REQUEST (upload unsupported in v1)', async () => {
    const { client, transport } = makeClient(() => jsonRes(rawStatus));
    const blob = new Blob(['x'], { type: 'application/x-bittorrent' });
    await expectErrorCode(client.addTorrent({ file: blob }), 'BAD_REQUEST');
    expect(transport.calls).toHaveLength(0);
  });

  it('neither link nor file -> BAD_REQUEST', async () => {
    const { client } = makeClient(() => jsonRes(rawStatus));
    await expectErrorCode(client.addTorrent({}), 'BAD_REQUEST');
  });
});

describe('removeTorrent / dropTorrent', () => {
  it('exact bodies and void resolution on 200 empty', async () => {
    const { client, transport } = makeClient(() => res(200, ''));
    await client.removeTorrent(HASH);
    await client.dropTorrent(HASH);
    expect(JSON.parse(transport.calls[0]?.body ?? '{}')).toEqual({ action: 'rem', hash: HASH });
    expect(JSON.parse(transport.calls[1]?.body ?? '{}')).toEqual({ action: 'drop', hash: HASH });
  });
});

describe('getStat', () => {
  it('fetches via /torrents get and maps to TorrentStat', async () => {
    const { client, transport } = makeClient(() => jsonRes(rawStatus));
    const stat = await client.getStat(HASH);
    expect(stat.state).toBe('working');
    expect(stat.downloadSpeedBps).toBe(1024.5);
    expect(JSON.parse(transport.calls[0]?.body ?? '{}')).toEqual({ action: 'get', hash: HASH });
  });

  it('mapTorrentStat is pure: unknown enum fails closed', () => {
    expect(() => mapTorrentStat({ stat: 99 })).toThrow(TorrServerError);
  });
});

describe('viewed', () => {
  it('getViewed: POST /viewed {action:"list"} and maps entries', async () => {
    const { client, transport } = makeClient(() =>
      jsonRes([
        { hash: HASH, file_index: 2, timecode: 123.5 },
        { hash: 'b'.repeat(40), file_index: 0, timecode: 0 },
      ]),
    );
    const list = await client.getViewed();
    expect(list).toEqual([
      { hash: HASH, fileIndex: 2, timecode: 123.5 },
      { hash: 'b'.repeat(40), fileIndex: 0, timecode: 0 },
    ]);
    expect(transport.calls[0]?.url).toBe('http://127.0.0.1:8090/viewed');
    expect(JSON.parse(transport.calls[0]?.body ?? '{}')).toEqual({ action: 'list' });
  });

  it('setViewed: exact snake_case body', async () => {
    const { client, transport } = makeClient(() => res(200, ''));
    await client.setViewed({ hash: HASH, fileIndex: 2, timecode: 123.5 });
    expect(JSON.parse(transport.calls[0]?.body ?? '{}')).toEqual({
      action: 'set',
      hash: HASH,
      file_index: 2,
      timecode: 123.5,
    });
  });

  it('getViewed: invalid JSON -> BAD_RESPONSE', async () => {
    const { client } = makeClient(() => res(200, 'oops'));
    await expectErrorCode(client.getViewed(), 'BAD_RESPONSE');
  });
});

describe('getSubtitles', () => {
  it('GET /subs/{hash}/{id} and resolves relative track URLs', async () => {
    const { client, transport } = makeClient(() =>
      jsonRes([
        { index: 0, name: 'ru.srt', title: 'Русские', lang: 'ru', format: 'srt', url: 'subs/0/ru.srt' },
        { index: 1, name: 'en.vtt', title: '', lang: 'en', format: 'vtt', url: 'http://cdn.example/en.vtt' },
      ]),
    );
    const tracks = await client.getSubtitles(HASH, 3);
    expect(tracks).toEqual([
      {
        fileIndex: 0,
        name: 'ru.srt',
        title: 'Русские',
        lang: 'ru',
        format: 'srt',
        url: 'http://127.0.0.1:8090/subs/0/ru.srt',
      },
      {
        fileIndex: 1,
        name: 'en.vtt',
        title: '',
        lang: 'en',
        format: 'vtt',
        url: 'http://cdn.example/en.vtt',
      },
    ]);
    expect(transport.calls[0]?.method).toBe('GET');
    expect(transport.calls[0]?.url).toBe(`http://127.0.0.1:8090/subs/${HASH}/3`);
  });
});

describe('buildStreamUrl', () => {
  it('delegates to the pure URL builder without any request', async () => {
    const { client, transport } = makeClient(() => res(200, ''));
    const url = client.buildStreamUrl(HASH, 1);
    expect(url).toBe(`http://127.0.0.1:8090/stream?link=${HASH}&index=1&play=`);
    expect(transport.calls).toHaveLength(0);
  });
});

describe('timeouts and retries', () => {
  it('hanging transport -> TIMEOUT after timeoutMs, retried up to maxRetries', async () => {
    const { client, transport } = makeClient(() => 'hang', { timeoutMs: 20, maxRetries: 2 });
    await expectErrorCode(client.ping(), 'TIMEOUT');
    expect(transport.calls).toHaveLength(3);
  });

  it('persistent 503 -> SERVER_ERROR after 1 + 2 retries', async () => {
    const { client, transport } = makeClient(() => res(503, ''), { maxRetries: 2 });
    await expectErrorCode(client.ping(), 'SERVER_ERROR');
    expect(transport.calls).toHaveLength(3);
  });

  it('transient 500 then 200 -> success, 2 calls', async () => {
    const { client, transport } = makeClient((_req, i) => (i === 0 ? res(500, '') : textRes('1.0')));
    const status = await client.ping();
    expect(status.version).toBe('1.0');
    expect(transport.calls).toHaveLength(2);
  });

  it('maxRetries: 0 -> single attempt', async () => {
    const { client, transport } = makeClient(() => res(503, ''), { maxRetries: 0 });
    await expectErrorCode(client.ping(), 'SERVER_ERROR');
    expect(transport.calls).toHaveLength(1);
  });

  it('400 -> BAD_REQUEST, not retried, body not echoed', async () => {
    const { client, transport } = makeClient(() => res(400, '{"error":"secret-ish detail"}'));
    try {
      await client.addTorrent({ link: 'magnet:?xt=urn:btih:invalid' });
      expect.unreachable('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(TorrServerError);
      expect((error as TorrServerError).code).toBe('BAD_REQUEST');
      expect((error as Error).message).not.toContain('secret-ish');
    }
    expect(transport.calls).toHaveLength(1);
  });

  it('empty link string -> local BAD_REQUEST without a request', async () => {
    const { client, transport } = makeClient(() => res(200, ''));
    await expectErrorCode(client.addTorrent({ link: '' }), 'BAD_REQUEST');
    expect(transport.calls).toHaveLength(0);
  });
});
