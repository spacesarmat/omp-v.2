import { describe, expect, it } from 'vitest';
import {
  OFFICIAL_DOWNLOAD_HOSTS,
  gplNotice,
  installTorrServer,
  type PinnedRelease,
} from './install.js';
import { TorrServerError } from '../errors.js';

const RELEASE: PinnedRelease = {
  version: '3.20',
  url: 'https://github.com/YouROK/TorrServer/releases/download/v3.20/torrserver-linux-x64.tar.gz',
  sha256: 'a'.repeat(64),
};

function fetcher(overrides: Partial<{
  data: Uint8Array;
  removeFails: boolean;
}> = {}) {
  const calls: { downloaded: string[]; removed: string[] } = {
    downloaded: [],
    removed: [],
  };
  return {
    calls,
    impl: {
      async download(url: string) {
        calls.downloaded.push(url);
        return { path: '/tmp/dl/torrserver.tar.gz', data: overrides.data ?? new Uint8Array([1, 2, 3]) };
      },
      async remove(path: string) {
        if (overrides.removeFails) {
          throw new Error('disk on fire');
        }
        calls.removed.push(path);
      },
    },
  };
}

function sha256(result: string) {
  return async (): Promise<string> => result;
}

describe('installTorrServer', () => {
  it('installs a pinned release from the official source', async () => {
    const f = fetcher();
    const result = await installTorrServer({
      releases: [RELEASE],
      version: '3.20',
      fetcher: f.impl,
      sha256: sha256(RELEASE.sha256),
    });
    expect(result).toEqual({
      version: '3.20',
      path: '/tmp/dl/torrserver.tar.gz',
      sha256: RELEASE.sha256,
    });
    expect(f.calls.downloaded).toEqual([RELEASE.url]);
    expect(f.calls.removed).toEqual([]);
  });

  it('checksum mismatch -> refuses AND deletes the download', async () => {
    const f = fetcher();
    const err = await installTorrServer({
      releases: [RELEASE],
      version: '3.20',
      fetcher: f.impl,
      sha256: sha256('b'.repeat(64)),
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TorrServerError);
    expect((err as TorrServerError).code).toBe('CHECKSUM_MISMATCH');
    expect(f.calls.downloaded).toHaveLength(1);
    expect(f.calls.removed).toEqual(['/tmp/dl/torrserver.tar.gz']);
  });

  it('checksum mismatch with a failing remove still reports CHECKSUM_MISMATCH', async () => {
    const f = fetcher({ removeFails: true });
    const err = await installTorrServer({
      releases: [RELEASE],
      version: '3.20',
      fetcher: f.impl,
      sha256: sha256('b'.repeat(64)),
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TorrServerError);
    expect((err as TorrServerError).code).toBe('CHECKSUM_MISMATCH');
  });

  it('version not in the allowlist -> refuses before any network access', async () => {
    const f = fetcher();
    const err = await installTorrServer({
      releases: [RELEASE],
      version: '9.9.9',
      fetcher: f.impl,
      sha256: sha256(RELEASE.sha256),
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TorrServerError);
    expect((err as TorrServerError).code).toBe('BAD_REQUEST');
    expect((err as Error).message).toMatch(/allowlist/i);
    expect(f.calls.downloaded).toEqual([]);
  });

  it('empty allowlist -> every version is refused', async () => {
    const f = fetcher();
    const err = await installTorrServer({
      releases: [],
      version: '3.20',
      fetcher: f.impl,
      sha256: sha256(RELEASE.sha256),
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TorrServerError);
    expect((err as TorrServerError).code).toBe('BAD_REQUEST');
    expect(f.calls.downloaded).toEqual([]);
  });

  it('non-official download host -> refuses (URL_INVALID)', async () => {
    const f = fetcher();
    const err = await installTorrServer({
      releases: [{ ...RELEASE, url: 'https://evil.example/torrserver.tar.gz' }],
      version: '3.20',
      fetcher: f.impl,
      sha256: sha256(RELEASE.sha256),
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TorrServerError);
    expect((err as TorrServerError).code).toBe('URL_INVALID');
    expect(f.calls.downloaded).toEqual([]);
  });

  it('plain http download -> refuses (INSECURE_TRANSPORT)', async () => {
    const f = fetcher();
    const err = await installTorrServer({
      releases: [{ ...RELEASE, url: 'http://github.com/YouROK/TorrServer/releases/download/v3.20/x.tar.gz' }],
      version: '3.20',
      fetcher: f.impl,
      sha256: sha256(RELEASE.sha256),
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TorrServerError);
    expect((err as TorrServerError).code).toBe('INSECURE_TRANSPORT');
    expect(f.calls.downloaded).toEqual([]);
  });

  it('official redirect hosts are accepted (objects.githubusercontent.com)', async () => {
    const f = fetcher();
    const url = 'https://objects.githubusercontent.com/redirected/asset.tar.gz';
    const result = await installTorrServer({
      releases: [{ ...RELEASE, url }],
      version: '3.20',
      fetcher: f.impl,
      sha256: sha256(RELEASE.sha256),
    });
    expect(result.path).toBe('/tmp/dl/torrserver.tar.gz');
    expect(f.calls.downloaded).toEqual([url]);
  });

  it('exposes the official host allowlist', () => {
    expect(OFFICIAL_DOWNLOAD_HOSTS).toContain('github.com');
    expect(OFFICIAL_DOWNLOAD_HOSTS).toContain('objects.githubusercontent.com');
    expect(OFFICIAL_DOWNLOAD_HOSTS).toContain('api.github.com');
  });

  it('GPL notice is available for the UI (license + source link)', () => {
    const notice = gplNotice();
    expect(notice).toMatch(/GPL-3\.0/);
    expect(notice).toMatch(/https:\/\/github\.com\/YouROK\/TorrServer/);
  });
});
