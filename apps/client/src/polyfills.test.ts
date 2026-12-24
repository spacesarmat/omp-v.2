// Polyfill unit tests (TV-client-phase): each polyfill must be installed
// ONLY when the built-in is absent, and must implement the exact surface
// the shipped code uses (Object.entries own-enumerable iteration,
// padStart(2, '0') hex formatting, multi-char fill). The tests delete the
// built-in, reset the module registry, import the polyfill module fresh,
// assert the restored behavior, and put the original descriptor back so
// the rest of the suite keeps its native implementations.
// Chromium 53 baseline: promise .then chains not needed here — vitest node
// environment; no DOM (owner decision: no DOM test libraries).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Deletes the built-in (if present) and returns its descriptor to restore. */
function takeBuiltin(
  owner: object,
  key: string,
): PropertyDescriptor | undefined {
  const d = Object.getOwnPropertyDescriptor(owner, key);
  if (d !== undefined) {
    delete (owner as Record<string, unknown>)[key];
  }
  return d;
}

function restoreBuiltin(
  owner: object,
  key: string,
  d: PropertyDescriptor | undefined,
): void {
  if (d !== undefined) {
    Object.defineProperty(owner, key, d);
  }
}

describe('polyfills (Chromium 53 baseline)', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('installs Object.entries with own-enumerable semantics when absent', async () => {
    const saved = takeBuiltin(Object, 'entries');
    try {
      expect(Object.entries).toBeUndefined();
      await import('./polyfills');
      const proto = { inherited: true } as Record<string, unknown>;
      const own = Object.create(proto) as Record<string, unknown>;
      own.a = 1;
      own.b = 'x';
      expect(Object.entries(own)).toEqual([
        ['a', 1],
        ['b', 'x'],
      ]);
      // Own enumerable props only (no inherited keys from proto).
      expect(
        Object.entries(own).some(([k]) => k === 'inherited'),
      ).toBe(false);
      // Empty object -> empty array.
      expect(Object.entries({})).toEqual([]);
    } finally {
      restoreBuiltin(Object, 'entries', saved);
    }
  });

  it('keeps the native Object.entries when present', async () => {
    const native = Object.entries;
    const saved = takeBuiltin(Object, 'entries');
    try {
      // Nothing deleted -> polyfill must not override anything.
      Object.entries = native;
      await import('./polyfills');
      expect(Object.entries).toBe(native);
    } finally {
      restoreBuiltin(Object, 'entries', saved);
    }
  });

  it('installs Object.values when absent', async () => {
    const saved = takeBuiltin(Object, 'values');
    try {
      expect(Object.values).toBeUndefined();
      await import('./polyfills');
      const own = { a: 1, b: 2 } as Record<string, unknown>;
      expect(Object.values(own)).toEqual([1, 2]);
      expect(Object.values({})).toEqual([]);
    } finally {
      restoreBuiltin(Object, 'values', saved);
    }
  });

  it('installs padStart with the dedupe hex case and multi-char fill', async () => {
    const saved = takeBuiltin(String.prototype, 'padStart');
    try {
      expect(String.prototype.padStart).toBeUndefined();
      await import('./polyfills');
      // dedupe.ts: hex byte formatting.
      expect((0xf as number).toString(16).padStart(2, '0')).toBe('0f');
      expect('7'.padStart(2, '0')).toBe('07');
      expect('ab'.padStart(2, '0')).toBe('ab');
      // Longer target + multi-char fill string.
      expect('x'.padStart(5, 'ab')).toBe('ababx');
      // Empty fill: native semantics — string unchanged (no infinite loop).
      expect('x'.padStart(3, '')).toBe('x');
      // No-op when already long enough.
      expect('abc'.padStart(2, '0')).toBe('abc');
      // Default fill is a space.
      expect('x'.padStart(3)).toBe('  x');
    } finally {
      restoreBuiltin(String.prototype, 'padStart', saved);
    }
  });

  it('installs padEnd symmetrically', async () => {
    const saved = takeBuiltin(String.prototype, 'padEnd');
    try {
      expect(String.prototype.padEnd).toBeUndefined();
      await import('./polyfills');
      expect('x'.padEnd(3, '0')).toBe('x00');
      expect('x'.padEnd(5, 'ab')).toBe('xabab');
      // Empty fill: native semantics — string unchanged (no infinite loop).
      expect('x'.padEnd(3, '')).toBe('x');
      expect('abc'.padEnd(2)).toBe('abc');
      expect('x'.padEnd(3)).toBe('x  ');
    } finally {
      restoreBuiltin(String.prototype, 'padEnd', saved);
    }
  });

  // Live TV finding (2026-12-24, webOS 4.0 / Chromium 53): Preact 11
  // schedules every re-render through queueMicrotask; on Chromium 53 the
  // first setState threw `queueMicrotask is not defined` as an unhandled
  // rejection and the splash phase machine never left 'initializing'. The
  // polyfill must exist and behave like the native (microtask-ordered) call.
  // The tests use an isolated fake-window object: the polyfill is
  // window-guarded, so a fresh object without the built-ins exercises the
  // install path without mutating the Node engine globals.
  it('installs queueMicrotask on the window scope when absent', async () => {
    const g = globalThis as Record<string, unknown>;
    const hadWindow = 'window' in g;
    const savedWindow = g.window;
    const fakeWindow: Record<string, unknown> = {};
    g.window = fakeWindow;
    try {
      await import('./polyfills');
      expect(typeof fakeWindow.queueMicrotask).toBe('function');
      // Microtask semantics: the callback runs before timers and after the
      // synchronous tail (same ordering the native API guarantees).
      const order: string[] = [];
      (fakeWindow.queueMicrotask as (cb: () => void) => void)(() => {
        order.push('micro');
      });
      setTimeout(() => {
        order.push('timer');
      }, 0);
      order.push('sync');
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 20);
      });
      expect(order).toEqual(['sync', 'micro', 'timer']);
    } finally {
      if (hadWindow) {
        g.window = savedWindow;
      } else {
        delete g.window;
      }
    }
  });

  // Native queueMicrotask reports a throwing callback as an UNCAUGHT error
  // (window.onerror / window error listeners), not as an unhandled promise
  // rejection (CodeRabbit PR #76). The polyfill rethrows from a macrotask:
  // the fake window's setTimeout captures the rethrow the way the real
  // browser reports it to global error listeners.
  it('reports a throwing callback through the uncaught-error path', async () => {
    const g = globalThis as Record<string, unknown>;
    const hadWindow = 'window' in g;
    const savedWindow = g.window;
    let thrown: unknown;
    let thrownAsync = false;
    const fakeWindow: Record<string, unknown> = {
      setTimeout: (fn: () => void): void => {
        // Emulate the browser: the exception thrown inside the macrotask
        // surfaces to the global error reporting, not to a promise chain.
        thrownAsync = true;
        try {
          fn();
        } catch (error) {
          thrown = error;
        }
      },
    };
    g.window = fakeWindow;
    try {
      await import('./polyfills');
      let ran = false;
      (fakeWindow.queueMicrotask as (cb: () => void) => void)(() => {
        ran = true;
        throw new Error('boom');
      });
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 20);
      });
      expect(ran).toBe(true);
      expect(thrownAsync).toBe(true);
      expect((thrown as Error).message).toBe('boom');
    } finally {
      if (hadWindow) {
        g.window = savedWindow;
      } else {
        delete g.window;
      }
    }
  });

  it('keeps the native queueMicrotask when present', async () => {
    const g = globalThis as Record<string, unknown>;
    const hadWindow = 'window' in g;
    const savedWindow = g.window;
    const native = (): void => {
      void 0;
    };
    const fakeWindow: Record<string, unknown> = {
      queueMicrotask: native,
    };
    g.window = fakeWindow;
    try {
      await import('./polyfills');
      // Nothing missing -> the polyfill must not override the existing.
      expect(fakeWindow.queueMicrotask).toBe(native);
    } finally {
      if (hadWindow) {
        g.window = savedWindow;
      } else {
        delete g.window;
      }
    }
  });

  // Same TV finding chain: any bundled dependency reading the bare global
  // `globalThis` (uuid.ts used `globalThis.crypto`) throws a ReferenceError
  // on Chromium 53 (Chrome 71+). The alias polyfill makes the bare global
  // resolve to the window object.
  it('installs window.globalThis as a self-reference when absent', async () => {
    const g = globalThis as Record<string, unknown>;
    const hadWindow = 'window' in g;
    const savedWindow = g.window;
    const fakeWindow: Record<string, unknown> = {};
    g.window = fakeWindow;
    try {
      await import('./polyfills');
      expect(fakeWindow.globalThis).toBe(fakeWindow);
    } finally {
      if (hadWindow) {
        g.window = savedWindow;
      } else {
        delete g.window;
      }
    }
  });

  it('keeps the existing globalThis when present', async () => {
    const g = globalThis as Record<string, unknown>;
    const hadWindow = 'window' in g;
    const savedWindow = g.window;
    const marker: Record<string, unknown> = { existing: true };
    marker.globalThis = marker;
    g.window = marker;
    try {
      await import('./polyfills');
      // Nothing missing -> the polyfill must not override the existing.
      expect(marker.globalThis).toBe(marker);
    } finally {
      if (hadWindow) {
        g.window = savedWindow;
      } else {
        delete g.window;
      }
    }
  });
});
