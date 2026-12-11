// Catalog content-focus scope (CodeRabbit finding, PR #18). The catalog
// screen renders on TV, and the shell's d-pad handler was navigation-only:
// Left/Right moved the nav ring, Up/Down did nothing on the catalog and
// Enter always routed the ring - a remote user could not reach the Films /
// Series tabs or a failed rail's Retry button. This module adds the
// missing content scope: a flat index model over the catalog's buttons
// (DOM order = visual order), engaged with Down, left with Up from the
// first element, moved with all four arrows (Left/Right wrap, like the
// nav ring) and activated with Enter.
//
// Design notes:
// - Pure index model in the spirit of focus.ts: the element list is
//   dynamic (rails mount/unmount with load state), so the list is
//   resolved through an injected query at key time and the index is
//   clamped/wrapped against it - no stored element references.
// - Visual ring only (data-tv-focus attribute, styled in tv.css): the TV
//   nav ring is visual-only too (DOM :focus is deliberately not styled on
//   TV), and Enter activation goes through an explicit click() call, so
//   the scope never fights native focus semantics.
// - The query is injected (not imported by the model) so the index math
//   stays unit-testable without DOM libraries (owner decision).
//
// Chromium 53 baseline: no optional chaining, no nullish coalescing,
// Array.prototype.indexOf/modulo arithmetic only (repo rule).

export interface ContentFocusModel {
  // True while the content scope owns the d-pad; false = the nav ring
  // (Shell's navigation-only handler) is in charge.
  engaged(): boolean;
  // Current focus index within the content list (meaningful only while
  // engaged).
  index(): number;
  // Handle one keydown. Returns true when the content scope consumed the
  // key (the caller must preventDefault); false = fall through to the
  // nav-ring handler.
  handleKey(key: string): boolean;
  // Drop engagement and index (route left the catalog).
  reset(): void;
}

// The catalog's focusable content buttons in DOM order. Exported for the
// composition root (App) to inject; tests inject their own query.
export function catalogContentButtons(): HTMLElement[] {
  const root = document.querySelector('.omp-catalog');
  if (root === null) {
    return [];
  }
  const nodes = root.querySelectorAll('button');
  const out: HTMLElement[] = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const el = nodes[i];
    if (el !== undefined) {
      out.push(el);
    }
  }
  return out;
}

export function createContentFocusModel(
  query: () => HTMLElement[],
): ContentFocusModel {
  let engaged = false;
  let index = 0;

  // Ring bookkeeping: exactly one element carries data-tv-focus="true".
  function clearRing(items: HTMLElement[]): void {
    for (let i = 0; i < items.length; i += 1) {
      const el = items[i];
      if (el !== undefined) {
        el.removeAttribute('data-tv-focus');
      }
    }
  }

  function applyRing(items: HTMLElement[], at: number): void {
    clearRing(items);
    const target = items[at];
    if (target !== undefined) {
      target.setAttribute('data-tv-focus', 'true');
    }
  }

  function handleKey(key: string): boolean {
    if (key === 'ArrowDown') {
      const items = query();
      if (items.length === 0) {
        // Nothing focusable (catalog unmounted): stay with the ring.
        return false;
      }
      if (!engaged) {
        engaged = true;
        index = 0;
      } else if (index < items.length - 1) {
        // Clamp at the last element (vertical list semantics, focus.ts).
        index += 1;
      }
      applyRing(items, index);
      return true;
    }
    if (key === 'ArrowUp') {
      if (!engaged) {
        return false;
      }
      const items = query();
      if (items.length === 0) {
        // Content vanished: drop engagement, consume the key so the
        // nav-ring handler cannot route unexpectedly.
        engaged = false;
        index = 0;
        return true;
      }
      if (index === 0) {
        // Up from the first element leaves the scope: the nav ring owns
        // Left/Right/Enter again.
        engaged = false;
        index = 0;
        clearRing(items);
        return true;
      }
      index -= 1;
      applyRing(items, index);
      return true;
    }
    if (key === 'ArrowLeft' || key === 'ArrowRight') {
      if (!engaged) {
        // The nav ring owns horizontal movement while not engaged.
        return false;
      }
      const items = query();
      if (items.length === 0) {
        engaged = false;
        index = 0;
        return true;
      }
      const delta = key === 'ArrowRight' ? 1 : -1;
      // Wrap, like the TV nav ring (focus.ts wrap semantics).
      index = ((index + delta) % items.length + items.length) % items.length;
      applyRing(items, index);
      return true;
    }
    if (key === 'Enter') {
      if (!engaged) {
        // Enter routes the nav ring (Shell's handler).
        return false;
      }
      const items = query();
      if (items.length === 0) {
        engaged = false;
        index = 0;
        return true;
      }
      // Clamp: the list can shrink between renders (a rail switching to
      // loading unmounts its buttons).
      if (index > items.length - 1) {
        index = items.length - 1;
      }
      const target = items[index];
      if (target === undefined) {
        engaged = false;
        index = 0;
        return true;
      }
      // Explicit activation. The caller preventDefaults the keydown
      // afterwards, which cancels the browser's default Enter->click on
      // the DOM-focused element; net effect is exactly one click.
      target.click();
      return true;
    }
    return false;
  }

  return {
    engaged() {
      return engaged;
    },
    index() {
      return index;
    },
    handleKey,
    reset() {
      engaged = false;
      index = 0;
    },
  };
}