// Runtime API polyfills for the Chromium 53 baseline (webOS 4.0 / Tizen 4+).
// esbuild `target: 'chrome53'` transpiles SYNTAX only — built-in METHODS stay
// missing. This module must be imported FIRST in the entry: in the single
// classic IIFE chunk execution order follows import order, so these
// definitions run before any app or module code touches the APIs.
// Handwritten, dependency-free (owner rule: no new runtime deps); each
// polyfill is installed only when the built-in is absent, so modern
// platforms keep their native implementations.
// Object.entries (ES2017, Chrome 54+): sync/pull.ts, store.ts iterate
// snapshots/profile epochs/outbox patches with it.
if (typeof Object.entries !== 'function') {
  Object.entries = function entries(
    obj: Record<string, unknown>,
  ): Array<[string, unknown]> {
    const out: Array<[string, unknown]> = [];
    // Object.keys enumerates own enumerable props only (spec semantics).
    const keys = Object.keys(obj);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (key !== undefined) {
        out.push([key, obj[key]]);
      }
    }
    return out;
  };
}

// Object.values (ES2017, Chrome 54+): cheap alongside entries; current
// production code does not call it, but the pattern above (Object.keys
// walk) covers future call sites for free.
if (typeof Object.values !== 'function') {
  Object.values = function values(
    obj: Record<string, unknown>,
  ): Array<unknown> {
    const out: Array<unknown> = [];
    const keys = Object.keys(obj);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (key !== undefined) {
        out.push(obj[key]);
      }
    }
    return out;
  };
}

// String.prototype.padStart/padEnd (ES2017, Chrome 57+): dedupe.ts hex
// formatting relies on padStart(2, '0').
if (typeof String.prototype.padStart !== 'function') {
  String.prototype.padStart = function padStart(
    this: string,
    targetLength: number,
    padString?: string,
  ): string {
    const s = String(this);
    const fill = padString === undefined ? ' ' : String(padString);
    const len = targetLength > s.length ? targetLength - s.length : 0;
    if (len === 0) {
      return s;
    }
    // Empty fill: native padStart/padEnd return the string unchanged; the
    // loop below would never grow `pad` and hang the page (Greptile PR#72).
    if (fill.length === 0) {
      return s;
    }
    // Repeat the fill to at least len chars (fill may be multi-char).
    let pad = '';
    while (pad.length < len) {
      pad += fill;
    }
    return pad.slice(0, len) + s;
  };
}

if (typeof String.prototype.padEnd !== 'function') {
  String.prototype.padEnd = function padEnd(
    this: string,
    targetLength: number,
    padString?: string,
  ): string {
    const s = String(this);
    const fill = padString === undefined ? ' ' : String(padString);
    const len = targetLength > s.length ? targetLength - s.length : 0;
    if (len === 0) {
      return s;
    }
    // Empty fill: same native semantics / no-hang guard as padStart above.
    if (fill.length === 0) {
      return s;
    }
    let pad = '';
    while (pad.length < len) {
      pad += fill;
    }
    return s + pad.slice(0, len);
  };
}

// queueMicrotask (Chrome 71+; live TV finding 2026-12-24): Preact 11
// schedules every re-render through it — on the real webOS 4.0 TV the first
// setState threw `queueMicrotask is not defined` as an unhandled rejection
// and the splash phase machine never left 'initializing'. Promise-based
// install preserves the microtask ordering the native API guarantees.
// Window-guarded: the classic bundle always runs in a browser (window is
// the C53 global), and the polyfill tests point window at a fake object.
// A throwing callback must surface as an UNCAUGHT error (window.onerror /
// window error listeners), not as an unhandled promise rejection
// (CodeRabbit PR #76): the rethrow therefore happens from a macrotask,
// where the throw reaches the global error reporting path.
if (
  typeof window !== 'undefined' &&
  typeof window.queueMicrotask !== 'function'
) {
  window.queueMicrotask = function queueMicrotaskPolyfill(
    callback: () => void,
  ): void {
    void Promise.resolve().then(function (): void {
      try {
        callback();
      } catch (error) {
        // Native queueMicrotask reports the exception out-of-band; a bare
        // throw inside .then would only become an unhandled rejection.
        window.setTimeout(function (): void {
          throw error;
        }, 0);
      }
    });
  };
}

// globalThis (Chrome 71+): bare references to the missing global throw a
// ReferenceError on Chromium 53 even when unused paths ship (bundled
// dependency code may read `globalThis.crypto` etc.). A self-reference
// alias resolves every bare `globalThis` read to the window object.
if (
  typeof window !== 'undefined' &&
  typeof window.globalThis === 'undefined'
) {
  // lib.dom types mark the property readonly; on Chromium 53 it is a plain
  // writable global like any other, so the alias is assigned through a cast.
  (window as unknown as { globalThis: unknown }).globalThis = window;
}

// Module marker (TS2306: an import target must be a module); the polyfills
// above are pure side effects.
export {};
