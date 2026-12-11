// Settings store (app shell plan Task 2). Pure in-memory core with an
// injected persistence port (StorageLike): the core has no DOM dependency,
// so tests run without DOM libraries (owner decision: no new test
// dependencies). The browser wrapper adds localStorage behind a typeof
// guard; ADR-016 reserves device-local stores, and the versioned key
// (omp.settings.v1) leaves room for migrations.
//
// Chromium 53 baseline: no optional chaining, no nullish coalescing, no
// object spread (ES2018+); Object.assign instead (repo rule, splash plan
// precedent).

export type Language = 'ru' | 'en';

export interface SettingsState {
  language: Language;
  // TMDB API key / read access token (mechanics TZ 2.1-2.3). Device-local
  // secret: persisted in localStorage next to the other settings; the
  // production contract moves it behind the backend proxy (Phase 3.5).
  tmdbApiKey: string;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface SettingsStore {
  get(): SettingsState;
  set(patch: Partial<SettingsState>): void;
  subscribe(listener: (state: SettingsState) => void): () => void;
}

export const SETTINGS_STORAGE_KEY = 'omp.settings.v1';

// Persisted keys are capped: a v4 read access token is a JWT (~200-400
// chars), 1024 leaves headroom while rejecting garbage blobs.
const TMDB_KEY_MAX_LEN = 1024;

const DEFAULT_STATE: SettingsState = { language: 'ru', tmdbApiKey: '' };

function isLanguage(value: unknown): value is Language {
  return value === 'ru' || value === 'en';
}

// Persisted state is untrusted input: anything unreadable, unparsable or
// out-of-domain falls back to defaults without throwing (private-mode
// WebViews, corrupted keys, older schemas).
function readPersisted(
  storage: StorageLike,
  key: string,
): Partial<SettingsState> {
  let raw: string | null;
  try {
    raw = storage.getItem(key);
  } catch (error) {
    void error;
    return {};
  }
  if (raw === null) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) {
      return {};
    }
    const parsedObject = parsed as { language?: unknown; tmdbApiKey?: unknown };
    const out: Partial<SettingsState> = {};
    if (isLanguage(parsedObject.language)) {
      out.language = parsedObject.language;
    }
    // Additive field (mechanics TZ 2.1): records written before it existed
    // simply lack the key and keep the default; wrong types fall back too.
    if (typeof parsedObject.tmdbApiKey === 'string') {
      out.tmdbApiKey = parsedObject.tmdbApiKey.slice(0, TMDB_KEY_MAX_LEN);
    }
    return out;
  } catch (error) {
    void error;
    return {};
  }
}

export interface CreateSettingsStoreOptions {
  storage?: StorageLike;
  key?: string;
  initial?: Partial<SettingsState>;
}

export function createSettingsStore(
  opts?: CreateSettingsStoreOptions,
): SettingsStore {
  const storage = opts && opts.storage ? opts.storage : null;
  const key = (opts && opts.key) || SETTINGS_STORAGE_KEY;

  // Precedence: defaults < initial < valid persisted state.
  let state: SettingsState = Object.assign({}, DEFAULT_STATE);
  if (opts && opts.initial) {
    state = Object.assign(state, opts.initial);
  }
  if (storage) {
    state = Object.assign(state, readPersisted(storage, key));
  }

  const listeners: Array<(state: SettingsState) => void> = [];

  return {
    get() {
      return state;
    },
    set(patch: Partial<SettingsState>) {
      const next = Object.assign({}, state, patch);
      // Defensive: never persist or expose an out-of-domain language.
      if (!isLanguage(next.language)) {
        next.language = DEFAULT_STATE.language;
      }
      const changed =
        next.language !== state.language ||
        next.tmdbApiKey !== state.tmdbApiKey;
      state = next;
      if (changed) {
        // Review finding (app shell): persist only on an actual change -
        // a no-op set must not rewrite storage.
        if (storage) {
          try {
            storage.setItem(
              key,
              JSON.stringify({
                language: state.language,
                tmdbApiKey: state.tmdbApiKey,
              }),
            );
          } catch (error) {
            // Private mode / full storage: state stays in memory only.
            void error;
          }
        }
        for (let i = 0; i < listeners.length; i += 1) {
          const listener = listeners[i];
          if (listener) {
            listener(state);
          }
        }
      }
    },
    subscribe(listener: (state: SettingsState) => void) {
      listeners.push(listener);
      let removed = false;
      return () => {
        if (removed) {
          return;
        }
        removed = true;
        const index = listeners.indexOf(listener);
        if (index !== -1) {
          listeners.splice(index, 1);
        }
      };
    },
  };
}

// Browser wrapper (app shell plan Task 8 wires it into App). Returns null
// when localStorage is unavailable (restricted WebViews, non-browser
// contexts): callers fall back to a memory-only store.
export function createBrowserSettingsStore(): SettingsStore | null {
  // The availability guard must live INSIDE the try: in restricted WebViews
  // (sandboxed iframes, some TV/WebView policies) reading the localStorage
  // global getter itself throws SecurityError - not just getItem/setItem.
  // `typeof localStorage` evaluates that getter, so a guard outside the try
  // would abort the caller before the memory fallback could run (CodeRabbit
  // finding on PR #14; regression test in settings.test.ts).
  try {
    if (typeof localStorage === 'undefined') {
      return null;
    }
    return createSettingsStore({ storage: localStorage });
  } catch (error) {
    void error;
    return null;
  }
}