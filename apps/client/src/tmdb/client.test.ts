// TMDB client tests (mechanics TZ §3): auth heuristic, error mapping and
// the memory+storage cache with TTL. The transport is injected, so no DOM
// or network is involved (owner decision: no new test dependencies).

import { describe, expect, it } from 'vitest';
import { createTmdbClient } from './client';
import type { TmdbGetResult, TmdbTransport } from './client';

interface Call {
  url: string;
  headers: Record<string, string>;
}

function fakeTransport(
  responder: (url: string) => TmdbGetResult,
): { transport: TmdbTransport; calls: Call[] } {
  const calls: Call[] = [];
  const transport: TmdbTransport = {
    get(url: string, headers: Record<string, string>) {
      calls.push({ url, headers });
      return Promise.resolve(responder(url));
    },
  };
  return { transport, calls };
}

const OK_RESULT: TmdbGetResult = {
  status: 200,
  body: JSON.stringify({ page: 1, results: [{ id: 1, title: 'T' }] }),
};

describe('createTmdbClient auth', () => {
  it('sends a v4 JWT key as the Authorization header', () => {
    // Obviously fake fixture (not a real key): the client detects v4 keys by
    // the eyJ JWT prefix (client.ts), so the fixture must keep that shape.
    const fakeV4Key = 'eyJ' + 'hbGciOiJIUzI1NiJ9.payload.sig';
    const { transport, calls } = fakeTransport(() => OK_RESULT);
    const client = createTmdbClient({
      getApiKey: () => fakeV4Key,
      language: () => 'ru',
      transport,
    });
    return client.get('/movie/popular').then(() => {
      expect(calls).toHaveLength(1);
      const call = calls[0];
      if (call === undefined) {
        throw new Error('unreachable: one call expected');
      }
      expect(call.headers.Authorization).toBe('Bearer ' + fakeV4Key);
      expect(call.url.indexOf('api_key')).toBe(-1);
      expect(call.url.indexOf('language=ru-RU')).toBeGreaterThan(-1);
    });
  });

  it('sends a non-JWT key as the v3 api_key query parameter', () => {
    const { transport, calls } = fakeTransport(() => OK_RESULT);
    const client = createTmdbClient({
      getApiKey: () => 'v3key',
      language: () => 'en',
      transport,
    });
    return client.get('/movie/popular').then(() => {
      const call = calls[0];
      if (call === undefined) {
        throw new Error('unreachable: one call expected');
      }
      expect(call.url.indexOf('api_key=v3key')).toBeGreaterThan(-1);
      expect(call.url.indexOf('language=en-US')).toBeGreaterThan(-1);
      expect(call.headers.Authorization).toBeUndefined();
    });
  });

  it('rejects without a key instead of hitting the network', () => {
    const { transport, calls } = fakeTransport(() => OK_RESULT);
    const client = createTmdbClient({
      getApiKey: () => '  ',
      language: () => 'ru',
      transport,
    });
    return client.get('/movie/popular').then(
      () => {
        throw new Error('unreachable: must reject');
      },
      (error: Error) => {
        expect(error.message).toBe('tmdb:no-key');
        expect(calls).toHaveLength(0);
      },
    );
  });
});

describe('createTmdbClient errors', () => {
  it('maps a non-200 status to tmdb:<status>', () => {
    const { transport } = fakeTransport(() => ({ status: 401, body: '{}' }));
    const client = createTmdbClient({
      getApiKey: () => 'k',
      language: () => 'ru',
      transport,
    });
    return client.get('/movie/popular').then(
      () => {
        throw new Error('unreachable: must reject');
      },
      (error: Error) => {
        expect(error.message).toBe('tmdb:401');
      },
    );
  });

  it('maps unparsable bodies to tmdb:parse', () => {
    const { transport } = fakeTransport(() => ({ status: 200, body: 'nope' }));
    const client = createTmdbClient({
      getApiKey: () => 'k',
      language: () => 'ru',
      transport,
    });
    return client.get('/movie/popular').then(
      () => {
        throw new Error('unreachable: must reject');
      },
      (error: Error) => {
        expect(error.message).toBe('tmdb:parse');
      },
    );
  });
});

describe('createTmdbClient cache', () => {
  it('serves the second identical request from cache (one transport call)', () => {
    const { transport, calls } = fakeTransport(() => OK_RESULT);
    const client = createTmdbClient({
      getApiKey: () => 'k',
      language: () => 'ru',
      transport,
    });
    return client
      .get('/movie/popular')
      .then(() => client.get('/movie/popular'))
      .then(() => {
        expect(calls).toHaveLength(1);
      });
  });

  it('refetches after the TTL expires (injected clock)', () => {
    let at = 1000;
    const { transport, calls } = fakeTransport(() => OK_RESULT);
    const client = createTmdbClient({
      getApiKey: () => 'k',
      language: () => 'ru',
      transport,
      now: () => at,
      ttlMs: 500,
    });
    return client
      .get('/movie/popular')
      .then(() => {
        at = 1200; // inside TTL
        return client.get('/movie/popular');
      })
      .then(() => {
        at = 1600; // outside TTL
        return client.get('/movie/popular');
      })
      .then(() => {
        expect(calls).toHaveLength(2);
      });
  });

  it('keeps cache entries per language', () => {
    const { transport, calls } = fakeTransport(() => OK_RESULT);
    let lang: 'ru' | 'en' = 'ru';
    const client = createTmdbClient({
      getApiKey: () => 'k',
      language: () => lang,
      transport,
    });
    return client
      .get('/movie/popular')
      .then(() => {
        lang = 'en';
        return client.get('/movie/popular');
      })
      .then(() => {
        expect(calls).toHaveLength(2);
      });
  });

  it('reads persisted entries from storage on a new client', () => {
    const data: Record<string, string> = {};
    const storage = {
      getItem(key: string) {
        const value = data[key];
        return value === undefined ? null : value;
      },
      setItem(key: string, value: string) {
        data[key] = value;
      },
    };
    const first = fakeTransport(() => OK_RESULT);
    let secondCalls: Call[] = [];
    createTmdbClient({
      getApiKey: () => 'k',
      language: () => 'ru',
      transport: first.transport,
      storage,
    })
      .get('/movie/popular')
      .then(() => {
        expect(data['omp.tmdb.cache.v1']).toContain('/movie/popular');
        const second = fakeTransport(() => OK_RESULT);
        secondCalls = second.calls;
        return createTmdbClient({
          getApiKey: () => 'k',
          language: () => 'ru',
          transport: second.transport,
          storage,
        }).get('/movie/popular');
      })
      .then(() => {
        // Fresh client, same storage: served from the persisted cache.
        expect(secondCalls).toHaveLength(0);
      });
  });

  it('degrades to memory when storage throws', () => {
    const throwing = {
      getItem() {
        throw new Error('denied');
      },
      setItem() {
        throw new Error('denied');
      },
    };
    const { transport, calls } = fakeTransport(() => OK_RESULT);
    const client = createTmdbClient({
      getApiKey: () => 'k',
      language: () => 'ru',
      transport,
      storage: throwing,
    });
    return client
      .get('/movie/popular')
      .then(() => client.get('/movie/popular'))
      .then(() => {
        // Storage threw on read and write; the memory layer still answers
        // the second call without touching the transport again.
        expect(calls).toHaveLength(1);
      });
  });
});

describe('createTmdbClient checkKey', () => {
  it('resolves true on 200', () => {
    const { transport, calls } = fakeTransport(() => OK_RESULT);
    const client = createTmdbClient({
      getApiKey: () => 'k',
      language: () => 'ru',
      transport,
    });
    return client.checkKey().then((ok) => {
      expect(ok).toBe(true);
      const call = calls[0];
      if (call === undefined) {
        throw new Error('unreachable: one call expected');
      }
      expect(call.url.indexOf('/configuration')).toBeGreaterThan(-1);
    });
  });

  it('resolves false on 401', () => {
    const { transport } = fakeTransport(() => ({ status: 401, body: '{}' }));
    const client = createTmdbClient({
      getApiKey: () => 'k',
      language: () => 'ru',
      transport,
    });
    return client.checkKey().then((ok) => {
      expect(ok).toBe(false);
    });
  });

  it('resolves false without a key', () => {
    const { transport } = fakeTransport(() => OK_RESULT);
    const client = createTmdbClient({
      getApiKey: () => '',
      language: () => 'ru',
      transport,
    });
    return client.checkKey().then((ok) => {
      expect(ok).toBe(false);
    });
  });
});