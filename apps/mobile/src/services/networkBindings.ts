// TorrServer network bindings (SSID -> sourceId) for the mobile app, plan
// task 2. Mirrors the fail-safe storage handling of
// apps/client/src/services/torrserverPersistence.ts: unreadable, corrupt or
// throwing storage degrades to an empty binding map and never throws.
// Mobile stays self-contained: StorageLike is re-declared here with the same
// shape as apps/client/src/settings/settings.ts (no cross-app imports).
//
// Stored shape: JSON object { [ssid]: sourceId } under a versioned key.

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface NetworkBinding {
  ssid: string;
  sourceId: string;
}

export interface NetworkBindings {
  bind(ssid: string, sourceId: string): Promise<void>;
  unbind(ssid: string): Promise<void>;
  getForSsid(ssid: string): Promise<string | undefined>;
  list(): Promise<NetworkBinding[]>;
}

export const NETWORK_BINDINGS_KEY = 'omp.torrserver.network-bindings.v1';

/**
 * CodeRabbit PR #85: prototype-less dictionary for every binding map. A
 * persisted key like "__proto__"/"constructor" must stay a plain data entry -
 * on a normal object literal the assignment would hit the inherited setter
 * (prototype pollution / corrupted lookups). Same for every empty/error
 * return, so callers never observe a prototype-bearing map.
 */
function emptyBindings(): Record<string, string> {
  return Object.create(null) as Record<string, string>;
}

function readBindings(storage: StorageLike, key: string): Record<string, string> {
  let raw: string | null;
  try {
    raw = storage.getItem(key);
  } catch (error) {
    void error;
    return emptyBindings();
  }
  if (raw === null || raw === '') return emptyBindings();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    void error;
    return emptyBindings();
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return emptyBindings();
  }
  const bindings = emptyBindings();
  for (const [ssid, sourceId] of Object.entries(parsed)) {
    if (ssid !== '' && typeof sourceId === 'string' && sourceId !== '') {
      bindings[ssid] = sourceId;
    }
  }
  return bindings;
}

function writeBindings(storage: StorageLike, key: string, bindings: Record<string, string>): void {
  try {
    storage.setItem(key, JSON.stringify(bindings));
  } catch (error) {
    void error;
  }
}

export function createNetworkBindings(storage: StorageLike): NetworkBindings {
  function load(): Record<string, string> {
    return readBindings(storage, NETWORK_BINDINGS_KEY);
  }

  function save(bindings: Record<string, string>): void {
    writeBindings(storage, NETWORK_BINDINGS_KEY, bindings);
  }

  return {
    bind: (ssid: string, sourceId: string) => {
      const bindings = load();
      bindings[ssid] = sourceId;
      save(bindings);
      return Promise.resolve();
    },
    unbind: (ssid: string) => {
      const bindings = load();
      delete bindings[ssid];
      save(bindings);
      return Promise.resolve();
    },
    getForSsid: (ssid: string) => Promise.resolve(load()[ssid]),
    list: () => {
      const entries: NetworkBinding[] = Object.entries(load()).map(([ssid, sourceId]) => ({
        ssid,
        sourceId,
      }));
      entries.sort((a, b) => (a.ssid < b.ssid ? -1 : a.ssid > b.ssid ? 1 : 0));
      return Promise.resolve(entries);
    },
  };
}