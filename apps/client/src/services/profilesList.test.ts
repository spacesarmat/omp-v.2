// profilesList unit tests (re-pairing slice, companion UI): the helper
// opens the account store, lists NON-DELETED profiles, and closes it on
// BOTH outcomes. Tested on an injected fake store (owner decision: no
// fake-indexeddb). Chromium 53 baseline: .then chains only.
import { describe, expect, it } from 'vitest';
import { listActiveProfiles, type ProfileStoreLike } from './profilesList';

interface FakeCalls {
  inits: string[];
  listCalls: number;
  closes: number;
}

function makeFakeStore(
  profiles: Array<{ profileId: string; name: string; deleted?: boolean }>,
  calls: FakeCalls,
  failInit?: boolean,
  failList?: boolean,
): ProfileStoreLike {
  return {
    init(accountId: string): Promise<void> {
      calls.inits.push(accountId);
      if (failInit === true) {
        return Promise.reject(new Error('init failed'));
      }
      return Promise.resolve();
    },
    listProfiles(): Promise<
      Array<{ profileId: string; name: string; deleted?: boolean }>
    > {
      calls.listCalls += 1;
      if (failList === true) {
        return Promise.reject(new Error('list failed'));
      }
      return Promise.resolve(profiles);
    },
    close(): void {
      calls.closes += 1;
    },
  };
}

describe('listActiveProfiles', () => {
  it('lists non-deleted profiles and closes the store', () => {
    const calls: FakeCalls = { inits: [], listCalls: 0, closes: 0 };
    const store = makeFakeStore(
      [
        { profileId: 'p-1', name: 'Alice' },
        { profileId: 'p-2', name: 'Gone', deleted: true },
        { profileId: 'p-3', name: 'Bob' },
      ],
      calls,
    );
    return listActiveProfiles('acc-1', { createStore: () => store }).then(
      (out) => {
        expect(out).toEqual([
          { profileId: 'p-1', name: 'Alice' },
          { profileId: 'p-3', name: 'Bob' },
        ]);
        expect(calls.inits).toEqual(['acc-1']);
        expect(calls.listCalls).toBe(1);
        expect(calls.closes).toBe(1);
      },
    );
  });

  it('closes the store when listProfiles fails', () => {
    const calls: FakeCalls = { inits: [], listCalls: 0, closes: 0 };
    const store = makeFakeStore([], calls, false, true);
    return listActiveProfiles('acc-1', { createStore: () => store }).then(
      () => {
        throw new Error('expected rejection');
      },
      (e: Error) => {
        expect(String(e.message)).toContain('list failed');
        expect(calls.closes).toBe(1);
      },
    );
  });

  it('closes the store when init fails', () => {
    const calls: FakeCalls = { inits: [], listCalls: 0, closes: 0 };
    const store = makeFakeStore([], calls, true, false);
    return listActiveProfiles('acc-1', { createStore: () => store }).then(
      () => {
        throw new Error('expected rejection');
      },
      (e: Error) => {
        expect(String(e.message)).toContain('init failed');
        expect(calls.closes).toBe(1);
        expect(calls.listCalls).toBe(0);
      },
    );
  });
});
