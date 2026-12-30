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

  it('discards malformed persisted entries and keeps valid neighbors', () => {
    // CodeRabbit finding, PR #18: a corrupted persisted record used to
    // poison readCache - a null entry threw synchronously inside get()
    // (breaking the caller's rail loop) and shapeless entries could be
    // served as results. Valid neighbors must still be served.
    const at = 1000;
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
    data['omp.tmdb.cache.v1'] = JSON.stringify({
      // Valid and fresh: served from cache.
      '/movie/popular?language=ru-RU': { t: at, d: { page: 1, results: [] } },
      // Malformed: null entry (the old readCache threw on this).
      '/tv/popular?language=ru-RU': null,
      // Malformed: non-numeric timestamp.
      '/movie/top_rated?language=ru-RU': { t: 'x', d: { results: [] } },
      // Malformed: data without a results array or a numeric id.
      '/movie/upcoming?language=ru-RU': { t: at, d: { page: 1 } },
    });
    const { transport, calls } = fakeTransport(() => OK_RESULT);
    const client = createTmdbClient({
      getApiKey: () => 'k',
      language: () => 'ru',
      transport,
      storage,
      now: () => at,
      ttlMs: 500,
    });
    return client
      .get('/movie/popular')
      .then(() => client.get('/tv/popular'))
      .then(() => client.get('/movie/top_rated'))
      .then(() => client.get('/movie/upcoming'))
      .then(() => client.get('/movie/popular'))
      .then(() => {
        // The valid entry never hit the transport; the three malformed
        // entries were cache misses; the final repeat stayed cached.
        expect(calls).toHaveLength(3);
        for (let i = 0; i < calls.length; i += 1) {
          const call = calls[i];
          if (call === undefined) {
            continue;
          }
          expect(call.url.indexOf('/movie/popular')).toBe(-1);
        }
      });
  });

  it('accepts cached genre-list bodies (genres array)', () => {
    const at = 1000;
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
    data['omp.tmdb.cache.v1'] = JSON.stringify({
      '/genre/movie/list?language=ru-RU': {
        t: at,
        d: { genres: [{ id: 18, name: 'Драма' }] },
      },
    });
    const { transport, calls } = fakeTransport(() => OK_RESULT);
    const client = createTmdbClient({
      getApiKey: () => 'k',
      language: () => 'ru',
      transport,
      storage,
      now: () => at,
      ttlMs: 500,
    });
    return client.get('/genre/movie/list').then(() => {
      expect(calls).toHaveLength(0);
    });
  });

  it('falls back to an expired cached genre list when offline', () => {
    const at = 1000;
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
    data['omp.tmdb.cache.v1'] = JSON.stringify({
      '/genre/movie/list?language=ru-RU': {
        t: at,
        d: { genres: [{ id: 18, name: 'Драма' }] },
      },
    });
    let calls = 0;
    const transport: TmdbTransport = {
      get() {
        calls += 1;
        return Promise.reject(new Error('tmdb:network'));
      },
    };
    const client = createTmdbClient({
      getApiKey: () => 'k',
      language: () => 'ru',
      transport,
      storage,
      now: () => 5000,
      ttlMs: 500,
    });
    return client.get('/genre/movie/list').then(() => {
      expect(calls).toBe(1);
    });
  });

  it('serves a stale cached entry when the transport fails with tmdb:network', () => {
    let at = 1000;
    let offline = false;
    const calls: Call[] = [];
    const transport: TmdbTransport = {
      get(url: string, headers: Record<string, string>) {
        calls.push({ url, headers });
        if (offline) {
          return Promise.reject(new Error('tmdb:network'));
        }
        return Promise.resolve(OK_RESULT);
      },
    };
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
        at = 5000; // TTL expired
        offline = true;
        return client.get('/movie/popular');
      })
      .then((result) => {
        expect(result.results).toHaveLength(1);
        expect(result.stale).toBe(true);
        expect(calls).toHaveLength(2);
      });
  });

  it('marks a fresh network response with stale: false', () => {
    const { transport } = fakeTransport(() => OK_RESULT);
    const client = createTmdbClient({
      getApiKey: () => 'k',
      language: () => 'ru',
      transport,
    });
    return client.get('/movie/popular').then((result) => {
      expect(result.stale).toBe(false);
    });
  });

  it('serves a stale persisted entry on a new client while offline', () => {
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
    const online = fakeTransport(() => OK_RESULT);
    return createTmdbClient({
      getApiKey: () => 'k',
      language: () => 'ru',
      transport: online.transport,
      storage,
      now: () => 1000,
      ttlMs: 500,
    })
      .get('/movie/popular')
      .then(() => {
        const failing: TmdbTransport = {
          get() {
            return Promise.reject(new Error('tmdb:network'));
          },
        };
        return createTmdbClient({
          getApiKey: () => 'k',
          language: () => 'ru',
          transport: failing,
          storage,
          now: () => 5000,
          ttlMs: 500,
        }).get('/movie/popular');
      })
      .then((result) => {
        expect(result.results).toHaveLength(1);
      });
  });

  it('does not serve stale data for tmdb:401', () => {
    let at = 1000;
    let mode: 'ok' | '401' = 'ok';
    const transport: TmdbTransport = {
      get() {
        return Promise.resolve(mode === 'ok' ? OK_RESULT : { status: 401, body: '{}' });
      },
    };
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
        at = 5000;
        mode = '401';
        return client.get('/movie/popular');
      })
      .then(
        () => {
          throw new Error('unreachable: must reject');
        },
        (error: Error) => {
          expect(error.message).toBe('tmdb:401');
        },
      );
  });

  it('keeps persisted detail bodies (numeric id, no results) on reload', () => {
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
    const detail = { status: 200, body: JSON.stringify({ id: 550, title: 'Fight Club' }) };
    return createTmdbClient({
      getApiKey: () => 'k',
      language: () => 'ru',
      transport: fakeTransport(() => detail).transport,
      storage,
      now: () => 1000,
    })
      .get('/movie/550')
      .then(() => {
        const offline: TmdbTransport = {
          get() {
            return Promise.reject(new Error('tmdb:network'));
          },
        };
        return createTmdbClient({
          getApiKey: () => 'k',
          language: () => 'ru',
          transport: offline,
          storage,
          now: () => 99999999,
        }).get('/movie/550');
      })
      .then((result) => {
        expect((result as unknown as { id: number }).id).toBe(550);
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

  it('bypasses the cache: every check contacts the transport', () => {
    // CodeRabbit finding, PR #18: the cache key is key-independent, so a
    // cached /configuration answer would serve a stale verdict. checkKey
    // must never read or write the cache.
    const { transport, calls } = fakeTransport(() => OK_RESULT);
    const client = createTmdbClient({
      getApiKey: () => 'k',
      language: () => 'ru',
      transport,
    });
    return client
      .checkKey()
      .then(() => client.checkKey())
      .then(() => {
        expect(calls).toHaveLength(2);
      });
  });

  it('reports the verdict for the current key after a key change', () => {
    // The stale-verdict scenario from the finding: key A checked OK (the
    // old cache-based probe would remember it), then the user swaps in a
    // bad key - the verdict must follow the new key, not the cache.
    let key = 'good';
    const { transport } = fakeTransport((url) =>
      url.indexOf('api_key=bad') > -1 ? { status: 401, body: '{}' } : OK_RESULT,
    );
    const client = createTmdbClient({
      getApiKey: () => key,
      language: () => 'ru',
      transport,
    });
    return client
      .checkKey()
      .then((first) => {
        expect(first).toBe(true);
        key = 'bad';
        return client.checkKey();
      })
      .then((second) => {
        expect(second).toBe(false);
      });
  });
});