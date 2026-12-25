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
  // Reconcile the ring after the button list changed outside key
  // handling (a rail switched to loading and unmounted the ringed
  // button): clamp the index against the current list and re-apply the
  // ring; disengage when the list emptied (CodeRabbit finding, PR #18
  // second-round review).
  resync(): void;
  // Subscribe to engagement transitions (Shell hides the nav ring while
  // the content scope owns the d-pad). Returns the unsubscribe function.
  onEngagementChange(callback: (engaged: boolean) => void): () => void;
}

// The catalog's focusable content buttons in DOM order. Exported for the
// composition root (App) to inject; tests inject their own query.
// Poster cards (omp-catalog__chip articles) are included: on TV the d-pad
// must reach a poster (the owner's focus-scale expectation); Enter on a
// chip is a no-op until the detail screen exists (Phase 3+).
export function catalogContentButtons(): HTMLElement[] {
  const root = document.querySelector('.omp-catalog');
  if (root === null) {
    return [];
  }
  const nodes = root.querySelectorAll<HTMLElement>('button, .omp-catalog__chip');
  const out: HTMLElement[] = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const el = nodes[i];
    if (el !== undefined) {
      out.push(el);
    }
  }
  return out;
}

// Scroll a focused button into the visible content region (CodeRabbit
// finding, PR #18 second-round): the shell preventDefaults the arrow
// keys, so native arrow scrolling never happens and a ring applied
// off-screen would be invisible. The fixed zones (catalog header/tabs)
// and the mobile bottom nav are measured from the live DOM, so no layout
// constants are duplicated here; on desktop/tv the nav is not a bottom
// bar (desktop: side bar, tv: column), so only a small margin applies.
// Greptile PR #79: the scroll target must be the ACTUAL scroll container -
// on TV the layout scrolls the .omp-main pane (overflow-y: auto), so
// window.scrollBy() is a no-op and focus moves offscreen; poster rails
// are horizontal strips (.omp-catalog__rail-scroll), so the focused item
// is also scrolled horizontally inside its nearest overflow-x container.
// Chromium 53 baseline: querySelectorAll, getBoundingClientRect and
// getComputedStyle exist there, but Element.scrollBy does NOT (CodeRabbit
// PR #79: it is missing, not flag-gated, and the repo polyfills do not add
// it) - element scrolling uses the scrollTop/scrollLeft properties, which
// every baseline engine supports; window.scrollBy (line below) does exist.
export function scrollContentButtonIntoView(el: HTMLElement): void {
  const platform = document.documentElement.getAttribute('data-omp-platform');
  let top = 0;
  const zones = document.querySelectorAll(
    '.omp-catalog__header, .omp-catalog__tabs',
  );
  for (let i = 0; i < zones.length; i += 1) {
    const zone = zones[i];
    if (zone !== undefined) {
      const zoneBottom = zone.getBoundingClientRect().bottom;
      if (zoneBottom > top) {
        top = zoneBottom;
      }
    }
  }
  top += 8;
  let bottom = 8;
  if (platform === 'mobile') {
    const nav = document.querySelector('.omp-nav');
    if (nav !== null) {
      bottom = nav.getBoundingClientRect().height + 8;
    }
  }
  const rect = el.getBoundingClientRect();

  // Vertical: scroll the pane that actually scrolls. TV scrolls .omp-main;
  // mobile/desktop scroll the window (document).
  const pane = platform === 'tv' ? document.querySelector('.omp-main') : null;
  let delta = 0;
  if (pane !== null) {
    const paneRect = pane.getBoundingClientRect();
    const vTop = Math.max(paneRect.top, top);
    const vBottom = Math.min(paneRect.bottom, window.innerHeight) - bottom;
    if (rect.top < vTop) {
      delta = rect.top - vTop;
    } else if (rect.bottom > vBottom) {
      delta = rect.bottom - vBottom;
    }
  } else {
    if (rect.top < top) {
      delta = rect.top - top;
    } else if (rect.bottom > window.innerHeight - bottom) {
      delta = rect.bottom - (window.innerHeight - bottom);
    }
  }
  if (delta !== 0) {
    if (pane !== null) {
      // Element.scrollBy is absent on the Chromium 53 TV baseline (throws),
      // so scroll the pane via its scrollTop property (CodeRabbit PR #79).
      pane.scrollTop += delta;
    } else {
      window.scrollBy(0, delta);
    }
  }

  // Horizontal: reveal the item inside its nearest overflow-x strip
  // (rail posters scroll horizontally; Greptile PR #79).
  let strip: HTMLElement | null = el.parentElement;
  while (strip !== null) {
    const overflowX = window.getComputedStyle(strip).overflowX;
    if (overflowX === 'auto' || overflowX === 'scroll') {
      break;
    }
    strip = strip.parentElement;
  }
  if (strip !== null) {
    const stripRect = strip.getBoundingClientRect();
    const itemRect = el.getBoundingClientRect();
    let hdelta = 0;
    if (itemRect.left < stripRect.left + 8) {
      hdelta = itemRect.left - (stripRect.left + 8);
    } else if (itemRect.right > stripRect.right - 8) {
      hdelta = itemRect.right - (stripRect.right - 8);
    }
    if (hdelta !== 0) {
      // Element.scrollBy is absent on the Chromium 53 TV baseline; use the
      // scrollLeft property (CodeRabbit PR #79).
      strip.scrollLeft += hdelta;
    }
  }
}

// Pure offset math for scrollNavIntoView (exported and unit-tested
// without DOM, repo pattern). Best effort: land the nav below
// overlayBottom - the bottom of the fixed catalog header/tabs when they
// are mounted (CodeRabbit finding, PR #18 fourth-round). The browser
// clamps scrolling at the document top, so a static TV rail cannot
// always reach this offset; the fifth-round finding showed the reserve
// alone cannot guarantee clearance, and the TV layout now reserves the
// collision space itself (tv.css: the tab strip sits below the nav
// rail, catalog padding clears it). Without overlays (other routes)
// overlayBottom is 0 and the nav lands 8px below the viewport top, as
// in the third round. Returns the window.scrollBy delta (negative =
// scroll up).
export function navScrollOffset(
  navTop: number,
  navBottom: number,
  overlayBottom: number,
  viewportHeight: number,
): number {
  const top = overlayBottom + 8;
  if (navTop < top) {
    return navTop - top;
  }
  if (navBottom > viewportHeight) {
    return navBottom - viewportHeight + 8;
  }
  return 0;
}

// Scroll the navigation target into view when the content scope
// disengages (CodeRabbit finding, PR #18 third-round): the TV nav is a
// static top rail (tv.css), so the content scroll hook can leave the
// page far below it - after Up from the first element, Left/Right/Enter
// would operate on an off-screen nav target. The fixed catalog header/tabs
// are measured exactly like in scrollContentButtonIntoView and reserved
// before the offset is computed (fourth-round follow-up); on TV the
// guaranteed clearance comes from the layout itself (fifth-round fix in
// tv.css: the tab strip sits below the nav rail), because the browser
// clamps scrolling at the document top. Fixed navs (mobile
// bottom bar, desktop side bar) already sit inside the viewport, so the
// measurement is a no-op there, and the catalog keeps its scroll position
// otherwise (lower rails stay reachable). Chromium 53 baseline:
// querySelectorAll, getBoundingClientRect, window.scrollBy.
export function scrollNavIntoView(): void {
  const nav = document.querySelector('.omp-nav');
  if (nav === null) {
    return;
  }
  let overlayBottom = 0;
  const zones = document.querySelectorAll(
    '.omp-catalog__header, .omp-catalog__tabs',
  );
  for (let i = 0; i < zones.length; i += 1) {
    const zone = zones[i];
    if (zone !== undefined) {
      const bottom = zone.getBoundingClientRect().bottom;
      if (bottom > overlayBottom) {
        overlayBottom = bottom;
      }
    }
  }
  const rect = nav.getBoundingClientRect();
  const delta = navScrollOffset(
    rect.top,
    rect.bottom,
    overlayBottom,
    window.innerHeight,
  );
  if (delta !== 0) {
    window.scrollBy(0, delta);
  }
}

export function createContentFocusModel(
  query: () => HTMLElement[],
  // Optional scroll hook (App wires scrollContentButtonIntoView): called
  // with every newly ringed button so d-pad selection stays visible -
  // the shell preventDefaults the arrow keys, so native scrolling never
  // happens on its own (CodeRabbit finding, PR #18 second-round). Tests
  // inject a recorder.
  scroll?: (el: HTMLElement) => void,
  // Optional return-to-nav hook (App wires scrollNavIntoView): called
  // when a key or resync disengages the scope while the catalog page
  // stays mounted, so the d-pad returns to a visible nav target - the TV
  // nav is a static top rail and the content scroll hook can leave the
  // page far below it (CodeRabbit finding, PR #18 third-round). NOT
  // called by reset(): a route change unmounts the catalog and NavBar
  // re-focuses the active item itself. Tests inject a recorder.
  onReturnToNav?: () => void,
): ContentFocusModel {
  let engaged = false;
  let index = 0;
  const listeners: Array<(engaged: boolean) => void> = [];

  function notify(): void {
    for (let i = 0; i < listeners.length; i += 1) {
      const cb = listeners[i];
      if (cb !== undefined) {
        cb(engaged);
      }
    }
  }

  function setEngaged(next: boolean): void {
    if (next === engaged) {
      return;
    }
    engaged = next;
    notify();
  }

  // Disengage while the catalog page stays mounted: the d-pad returns to
  // the nav ring, so clear the ring (when a list is at hand) and let the
  // return-to-nav hook restore the nav's visibility (CodeRabbit finding,
  // PR #18 third-round). reset() keeps its own body: a route change
  // unmounts the catalog and must not scroll anything.
  function disengage(items: HTMLElement[] | null): void {
    setEngaged(false);
    index = 0;
    if (items !== null) {
      clearRing(items);
    }
    if (onReturnToNav !== undefined) {
      onReturnToNav();
    }
  }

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
      if (scroll !== undefined) {
        scroll(target);
      }
    }
  }

  function handleKey(key: string): boolean {
    if (key === 'ArrowDown') {
      const items = query();
      if (items.length === 0) {
        // Nothing focusable (catalog unmounted): stay with the ring.
        return false;
      }
      // Normalize a stale index before moving: a rail switching to
      // loading unmounts preceding buttons, so the stored index can
      // exceed the new last index. Without the clamp the ring would
      // clear without a target and further Down presses would not
      // recover it (CodeRabbit finding, PR #18 second-round).
      if (index > items.length - 1) {
        index = items.length - 1;
      }
      if (!engaged) {
        setEngaged(true);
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
        disengage(null);
        return true;
      }
      // Same stale-index normalization as ArrowDown (CodeRabbit finding,
      // PR #18 second-round).
      if (index > items.length - 1) {
        index = items.length - 1;
      }
      if (index === 0) {
        // Up from the first element leaves the scope: the nav ring owns
        // Left/Right/Enter again, and the return-to-nav hook scrolls the
        // nav target back into view (third-round finding).
        disengage(items);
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
        disengage(null);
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
        disengage(null);
        return true;
      }
      // Clamp: the list can shrink between renders (a rail switching to
      // loading unmounts its buttons).
      if (index > items.length - 1) {
        index = items.length - 1;
      }
      const target = items[index];
      if (target === undefined) {
        disengage(null);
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
      setEngaged(false);
      index = 0;
    },
    resync() {
      if (!engaged) {
        return;
      }
      const items = query();
      if (items.length === 0) {
        // List emptied while engaged: the d-pad returns to the nav ring,
        // which scrolls back into view like every other disengagement
        // (third-round finding).
        disengage(null);
        return;
      }
      // The ringed button may have unmounted (retry -> loading): clamp
      // and re-ring so the visible ring always matches the stored index
      // (CodeRabbit finding, PR #18 second-round).
      if (index > items.length - 1) {
        index = items.length - 1;
      }
      applyRing(items, index);
    },
    onEngagementChange(callback: (engaged: boolean) => void): () => void {
      listeners.push(callback);
      return () => {
        const at = listeners.indexOf(callback);
        if (at > -1) {
          listeners.splice(at, 1);
        }
      };
    },
  };
}