// Focus model (app shell plan Task 5). Pure index model over a flat item
// list: the TV top rail (d-pad, wrap) and any keyboard-list navigation
// move this index; components only apply classes/DOM focus from it, so
// the logic stays unit-testable without DOM libraries (owner decision).
//
// Semantics (plan Task 5):
// - size > 0: starts at 0; move(delta) shifts the index; wrap clamps or
//   loops; subscribers fire only when the index actually changes.
// - size <= 0: current() is -1 ("nothing focused"), move is a no-op
//   (ruling, Task 5: -1 distinguishes "empty" from "first item").
//
// Chromium 53 baseline: no optional chaining, no nullish coalescing
// (repo rule). Modulo with explicit sign fix is ES5-safe.

export interface FocusModel {
  current(): number;
  move(delta: number): void;
  subscribe(listener: (index: number) => void): () => void;
}

export interface FocusModelOptions {
  // True: the list loops (TV top rail, d-pad left/right). False: the
  // index clamps at both edges (vertical lists).
  wrap?: boolean;
}

export function createFocusModel(
  size: number,
  opts?: FocusModelOptions,
): FocusModel {
  const wrap = Boolean(opts && opts.wrap);
  let index = size > 0 ? 0 : -1;
  const listeners: Array<(index: number) => void> = [];

  function emit(): void {
    for (let i = 0; i < listeners.length; i += 1) {
      const listener = listeners[i];
      if (listener) {
        listener(index);
      }
    }
  }

  return {
    current() {
      return index;
    },
    move(delta: number) {
      if (size <= 0) {
        return;
      }
      let next = index + delta;
      if (wrap) {
        // ((n % m) + m) % m keeps the result in [0, m) for negative n.
        next = ((next % size) + size) % size;
      } else if (next < 0) {
        next = 0;
      } else if (next > size - 1) {
        next = size - 1;
      }
      if (next === index) {
        return;
      }
      index = next;
      emit();
    },
    subscribe(listener: (index: number) => void) {
      listeners.push(listener);
      let removed = false;
      return () => {
        if (removed) {
          return;
        }
        removed = true;
        const found = listeners.indexOf(listener);
        if (found !== -1) {
          listeners.splice(found, 1);
        }
      };
    },
  };
}