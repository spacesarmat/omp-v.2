// Active profiles for the approving side (re-pairing slice, companion UI):
// the approving account picks WHICH profile to bind the incoming device to
// (ADR-021 approve requires profileId — backend 422 without one). Chromium
// 53 baseline: promise .then chains only — no async/await, no spread.
// The real store is opened/initialized/closed per call (readonly semantics);
// tests inject a fake store factory instead of fake-indexeddb (owner
// decision: no new test dependencies).
import {
  UserDataStore,
  listProfiles as storeListProfiles,
  createUuid4,
  createUuid7,
} from '@omp/userdata';
import { appRandomSource } from '../session/csprng';

export interface ActiveProfile {
  profileId: string;
  name: string;
}

/** Minimal structural view the helper drives (the real UserDataStore is
 *  structurally assignable; tests inject a fake). */
export interface ProfileStoreLike {
  init(accountId: string): Promise<void>;
  listProfiles(): Promise<
    Array<{
      profileId: string;
      name: string;
      kind?: string;
      familyVisible?: boolean;
      createdAt?: number;
      deleted?: boolean;
    }>
  >;
  close(): void;
}

export interface ListActiveProfilesDeps {
  createStore?: (accountId: string) => ProfileStoreLike;
}

function defaultStore(): ProfileStoreLike {
  // Same CSPRNG injections as the composition root (userDataSync.ts).
  const store = new UserDataStore({
    factory: indexedDB,
    randomId: createUuid4({ randomSource: appRandomSource }),
    uuidProvider: createUuid7({ randomSource: appRandomSource }),
  });
  return {
    init(a: string): Promise<void> {
      return store.init(a);
    },
    listProfiles(): Promise<
      Array<{
        profileId: string;
        name: string;
        deleted?: boolean;
      }>
    > {
      return storeListProfiles(store);
    },
    close(): void {
      store.close();
    },
  };
}

export function listActiveProfiles(
  accountId: string,
  deps?: ListActiveProfilesDeps,
): Promise<ActiveProfile[]> {
  const createStore =
    deps !== undefined && deps.createStore !== undefined
      ? deps.createStore
      : defaultStore;
  const store = createStore(accountId);
  return store
    .init(accountId)
    .then(function (): Promise<
      Array<{
        profileId: string;
        name: string;
        kind?: string;
        familyVisible?: boolean;
        createdAt?: number;
        deleted?: boolean;
      }>
    > {
      return store.listProfiles();
    })
    .then(function (
      profiles: Array<{
        profileId: string;
        name: string;
        deleted?: boolean;
      }>,
    ): ActiveProfile[] {
      const out: ActiveProfile[] = [];
      for (let i = 0; i < profiles.length; i += 1) {
        const p = profiles[i];
        if (
          p !== undefined &&
          p.deleted !== true &&
          typeof p.profileId === 'string'
        ) {
          out.push({ profileId: p.profileId, name: p.name });
        }
      }
      return out;
    })
    .then(
      function (out: ActiveProfile[]): ActiveProfile[] {
        store.close();
        return out;
      },
      function (error: unknown): ActiveProfile[] {
        store.close();
        throw error;
      },
    );
}
