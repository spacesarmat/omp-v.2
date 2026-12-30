import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFetchTransport } from './tmdb-transport';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('createFetchTransport', () => {
  it('maps a fetch rejection to tmdb:network', async () => {
    vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
    const transport = createFetchTransport();
    await expect(transport.get('https://api.themoviedb.org/3/movie/popular', {})).rejects.toThrow(
      'tmdb:network',
    );
  });

  it('maps a body-read failure to tmdb:network so the offline cache fallback works', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve({
        status: 200,
        text: () => Promise.reject(new TypeError('Network request failed')),
      }),
    );
    const transport = createFetchTransport();
    await expect(transport.get('https://api.themoviedb.org/3/movie/popular', {})).rejects.toThrow(
      'tmdb:network',
    );
  });

  it('keeps a known HTTP error when its body cannot be read', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve({
        status: 401,
        text: () => Promise.reject(new TypeError('Network request failed')),
      }),
    );
    const transport = createFetchTransport();
    await expect(transport.get('https://api.themoviedb.org/3/movie/popular', {})).resolves.toEqual({
      status: 401,
      body: '',
    });
  });

  it('returns status and body on success', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve({ status: 200, text: () => Promise.resolve('{"results":[]}') }),
    );
    const transport = createFetchTransport();
    await expect(transport.get('https://api.themoviedb.org/3/movie/popular', {})).resolves.toEqual({
      status: 200,
      body: '{"results":[]}',
    });
  });
});
