// Form focus scope (app-wiring spec Task 8). TV remote users cannot reach
// the login form, the account/logout controls or the backend-URL editor
// with the d-pad while Shell's navigation-only handler owns Left/Right
// (Greptile P1). This module adds a content scope over a screen's static
// focusable controls, engaged with Down and left with Up from the first
// element, moved with all four arrows (wrap) and activated with Enter.
// Same design spirit as content-focus.ts: pure index model, injected query,
// no stored element references, Chromium 53 baseline.

// Text-like controls that Enter activation must focus. A synthetic click()
// does not move DOM focus (focus-on-click is user agent behaviour for trusted
// interactions only), so activating such a control with the remote has to call
// focus() explicitly — otherwise the on-screen keyboard never appears and the
// field cannot be filled (CodeRabbit Major, PR #68). Button-like controls keep
// click() activation. Chromium 53 baseline: array + indexOf, no Set.
const TEXT_CONTROL_TYPES = [
  'text',
  'email',
  'password',
  'search',
  'tel',
  'url',
];

function isTextControl(el: HTMLElement): boolean {
  if (el.tagName === 'TEXTAREA') {
    return true;
  }
  if (el.tagName !== 'INPUT') {
    return false;
  }
  const type = (el as HTMLInputElement).type;
  return TEXT_CONTROL_TYPES.indexOf(type) !== -1;
}

export interface FormFocusModel {
  // True while the form scope owns the d-pad; false = Shell's nav ring is
  // in charge.
  engaged(): boolean;
  // Current focus index within the form's controls (meaningful only while
  // engaged).
  index(): number;
  // Handle one keydown. Returns true when the form scope consumed the key
  // (the caller must preventDefault); false = fall through to Shell's
  // nav-ring handler.
  handleKey(key: string): boolean;
  // Explicitly engage the scope at a clamped control index and ring it
  // (the backup overlay selects its Close button as soon as it opens).
  engage(at?: number): void;
  // While locked, ArrowUp at the first control is consumed instead of
  // disengaging to Shell navigation (the modal backup overlay owns the
  // d-pad and scrolls its content with Up/Down).
  setLocked(locked: boolean): void;
  // Drop engagement and index (route left the screen).
  reset(): void;
  // Replace the control query (the active screen registers its controls
  // with the shared model after mount).
  setQuery(query: () => HTMLElement[]): void;
  // Subscribe to engagement transitions (Shell hides the nav ring while the
  // form scope owns the d-pad). Returns the unsubscribe function.
  onEngagementChange(callback: (engaged: boolean) => void): () => void;
}

export function createFormFocusModel(
  // Initial control query (may be replaced by setQuery). Resolves the
  // screen's focusable controls in DOM order at key time.
  initialQuery: () => HTMLElement[],
  // Optional scroll hook: called with every newly ringed control so d-pad
  // selection stays visible (Shell preventDefaults arrows, so native
  // scrolling never happens on its own).
  scroll?: (el: HTMLElement) => void,
): FormFocusModel {
  let currentQuery = initialQuery;
  let engaged = false;
  let locked = false;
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

  function disengage(items: HTMLElement[] | null): void {
    setEngaged(false);
    index = 0;
    if (items !== null) {
      clearRing(items);
    }
  }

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
      const items = currentQuery();
      if (items.length === 0) {
        return false;
      }
      if (index > items.length - 1) {
        index = items.length - 1;
      }
      if (!engaged) {
        setEngaged(true);
        index = 0;
      } else if (index < items.length - 1) {
        index += 1;
      }
      applyRing(items, index);
      return true;
    }
    if (key === 'ArrowUp') {
      if (!engaged) {
        return false;
      }
      const items = currentQuery();
      if (items.length === 0) {
        disengage(null);
        return true;
      }
      if (index > items.length - 1) {
        index = items.length - 1;
      }
      if (index === 0) {
        if (locked) {
          // Modal scope (backup overlay): Up at the first control scrolls
          // the overlay content instead of disengaging to Shell navigation;
          // consume the key and keep the ring on the first control.
          applyRing(items, 0);
        } else {
          disengage(items);
        }
        return true;
      }
      index -= 1;
      applyRing(items, index);
      return true;
    }
    if (key === 'ArrowLeft' || key === 'ArrowRight') {
      if (!engaged) {
        return false;
      }
      const items = currentQuery();
      if (items.length === 0) {
        disengage(null);
        return true;
      }
      const delta = key === 'ArrowRight' ? 1 : -1;
      index = ((index + delta) % items.length + items.length) % items.length;
      applyRing(items, index);
      return true;
    }
    if (key === 'Enter') {
      if (!engaged) {
        return false;
      }
      const items = currentQuery();
      if (items.length === 0) {
        disengage(null);
        return true;
      }
      if (index > items.length - 1) {
        index = items.length - 1;
      }
      const target = items[index];
      if (target === undefined) {
        disengage(null);
        return true;
      }
      // Focus text-like controls explicitly: a synthetic click() would not
      // move DOM focus, so the remote could never fill the field (see
      // isTextControl). Buttons keep click() activation.
      if (isTextControl(target)) {
        target.focus();
      } else {
        target.click();
      }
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
    engage(at?: number): void {
      const items = currentQuery();
      if (items.length === 0) {
        disengage(null);
        return;
      }
      let target = at === undefined ? index : at;
      if (target < 0) {
        target = 0;
      }
      if (target > items.length - 1) {
        target = items.length - 1;
      }
      index = target;
      if (!engaged) {
        setEngaged(true);
      }
      applyRing(items, index);
    },
    setLocked(next: boolean): void {
      locked = next;
    },
    setQuery(query: () => HTMLElement[]): void {
      // Disengage and clear BOTH the previous and the incoming rings before
      // swapping the query. A step change can reuse a control's DOM node at
      // the same position (LoginScreen Send Code -> Verify), so the node is
      // in the new query but no longer in the old one; clearing only the old
      // query would leave a stale data-tv-focus ring on it while the scope is
      // disengaged (CodeRabbit finding, PR #68).
      const previous = currentQuery();
      const incoming = query();
      disengage(previous);
      clearRing(incoming);
      currentQuery = query;
    },
    reset(): void {
      setEngaged(false);
      index = 0;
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
