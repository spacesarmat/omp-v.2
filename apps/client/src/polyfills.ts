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

// Module marker (TS2306: an import target must be a module); the polyfills
// above are pure side effects.
export {};
