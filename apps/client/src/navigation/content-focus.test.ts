// Content-focus scope tests (CodeRabbit finding, PR #18): engagement,
// movement (clamp/wrap), ring bookkeeping and Enter activation. The
// element query is injected, so no DOM libraries are involved (owner
// decision); fake elements record attribute and click calls.

import { describe, expect, it } from 'vitest';
import { createContentFocusModel, navScrollOffset } from './content-focus';

interface FakeElement {
  attrs: Record<string, string>;
  clicks: number;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  getAttribute(name: string): string | null;
  click(): void;
}

function fakeElement(): FakeElement {
  return {
    attrs: {},
    clicks: 0,
    setAttribute(name: string, value: string) {
      this.attrs[name] = value;
    },
    removeAttribute(name: string) {
      delete this.attrs[name];
    },
    getAttribute(name: string): string | null {
      const value = this.attrs[name];
      return value === undefined ? null : value;
    },
    click() {
      this.clicks += 1;
    },
  };
}

function asElements(count: number): HTMLElement[] {
  const out: HTMLElement[] = [];
  for (let i = 0; i < count; i += 1) {
    out.push(fakeElement() as unknown as HTMLElement);
  }
  return out;
}

function ringed(elements: HTMLElement[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < elements.length; i += 1) {
    const el = elements[i];
    if (el !== undefined && el.getAttribute('data-tv-focus') === 'true') {
      out.push(i);
    }
  }
  return out;
}

describe('content-focus engagement', () => {
  it('starts disengaged (the nav ring owns the d-pad)', () => {
    const model = createContentFocusModel(() => asElements(3));
    expect(model.engaged()).toBe(false);
  });

  it('Down engages and rings the first element', () => {
    const elements = asElements(3);
    const model = createContentFocusModel(() => elements);
    expect(model.handleKey('ArrowDown')).toBe(true);
    expect(model.engaged()).toBe(true);
    expect(ringed(elements)).toEqual([0]);
  });

  it('Up from the first element disengages and clears the ring', () => {
    const elements = asElements(3);
    const model = createContentFocusModel(() => elements);
    model.handleKey('ArrowDown');
    expect(model.handleKey('ArrowUp')).toBe(true);
    expect(model.engaged()).toBe(false);
    expect(ringed(elements)).toEqual([]);
  });

  it('Up while disengaged falls through to the nav handler', () => {
    const model = createContentFocusModel(() => asElements(3));
    expect(model.handleKey('ArrowUp')).toBe(false);
  });

  it('reset drops engagement', () => {
    const elements = asElements(2);
    const model = createContentFocusModel(() => elements);
    model.handleKey('ArrowDown');
    model.reset();
    expect(model.engaged()).toBe(false);
    expect(model.index()).toBe(0);
  });
});

describe('content-focus movement', () => {
  it('Down moves forward and clamps at the last element', () => {
    const elements = asElements(2);
    const model = createContentFocusModel(() => elements);
    model.handleKey('ArrowDown'); // 0
    model.handleKey('ArrowDown'); // 1
    model.handleKey('ArrowDown'); // clamp
    expect(model.index()).toBe(1);
    expect(ringed(elements)).toEqual([1]);
  });

  it('Up moves backward', () => {
    const elements = asElements(3);
    const model = createContentFocusModel(() => elements);
    model.handleKey('ArrowDown'); // engage at 0
    model.handleKey('ArrowDown'); // move to 1
    model.handleKey('ArrowUp'); // back to 0 (still engaged; Up from 0
    // would disengage - covered by the engagement tests above).
    expect(model.index()).toBe(0);
    expect(ringed(elements)).toEqual([0]);
  });

  it('Left/Right wrap like the nav ring and are inert while disengaged', () => {
    const elements = asElements(3);
    const model = createContentFocusModel(() => elements);
    // Disengaged: horizontal movement belongs to the nav ring.
    expect(model.handleKey('ArrowRight')).toBe(false);
    expect(model.handleKey('ArrowLeft')).toBe(false);
    model.handleKey('ArrowDown'); // engage at 0
    model.handleKey('ArrowLeft'); // wrap to the end
    expect(model.index()).toBe(2);
    expect(ringed(elements)).toEqual([2]);
    model.handleKey('ArrowRight'); // wrap to the start
    expect(model.index()).toBe(0);
    expect(ringed(elements)).toEqual([0]);
  });

  it('exactly one element carries the ring at a time', () => {
    const elements = asElements(3);
    const model = createContentFocusModel(() => elements);
    model.handleKey('ArrowDown');
    model.handleKey('ArrowRight');
    model.handleKey('ArrowRight');
    expect(ringed(elements)).toEqual([2]);
  });

  it('an empty content list never engages', () => {
    const model = createContentFocusModel(() => []);
    expect(model.handleKey('ArrowDown')).toBe(false);
    expect(model.engaged()).toBe(false);
  });
});

describe('content-focus activation', () => {
  it('Enter clicks the ringed element and is inert while disengaged', () => {
    const elements = asElements(3);
    const model = createContentFocusModel(() => elements);
    expect(model.handleKey('Enter')).toBe(false); // nav routing
    model.handleKey('ArrowDown');
    model.handleKey('ArrowRight');
    expect(model.handleKey('Enter')).toBe(true);
    const target = elements[1];
    expect(target).toBeDefined();
    expect((target as unknown as FakeElement).clicks).toBe(1);
  });

  it('Enter clamps a stale index after the list shrank', () => {
    let elements = asElements(3);
    const model = createContentFocusModel(() => elements);
    model.handleKey('ArrowDown');
    model.handleKey('ArrowDown');
    model.handleKey('ArrowDown'); // index 2
    // The list shrinks (a rail switched to loading): index 2 is stale.
    elements = asElements(1);
    expect(model.handleKey('Enter')).toBe(true);
    const target = elements[0];
    expect(target).toBeDefined();
    expect((target as unknown as FakeElement).clicks).toBe(1);
  });

  it('unrelated keys fall through', () => {
    const model = createContentFocusModel(() => asElements(2));
    expect(model.handleKey('Escape')).toBe(false);
    expect(model.handleKey('ArrowDown')).toBe(true);
    expect(model.handleKey('Tab')).toBe(false);
  });
});

describe('content-focus reconciliation (second-round findings)', () => {
  it('Down clamps a stale index after the list shrank and re-rings', () => {
    let elements = asElements(3);
    const model = createContentFocusModel(() => elements);
    model.handleKey('ArrowDown'); // engage at 0
    model.handleKey('ArrowDown'); // 1
    model.handleKey('ArrowDown'); // 2
    // A rail above switched to loading: its buttons unmounted.
    elements = asElements(1);
    expect(model.handleKey('ArrowDown')).toBe(true);
    expect(model.index()).toBe(0);
    expect(ringed(elements)).toEqual([0]);
  });

  it('Up clamps the stale index before moving (shrink below index)', () => {
    let elements = asElements(3);
    const model = createContentFocusModel(() => elements);
    model.handleKey('ArrowDown'); // engage at 0
    model.handleKey('ArrowDown'); // 1
    model.handleKey('ArrowDown'); // 2
    elements = asElements(2); // shrunk below the stored index
    expect(model.handleKey('ArrowUp')).toBe(true);
    // Clamp 2 -> 1, then Up -> 0 (still engaged; Up from 0 disengages).
    expect(model.index()).toBe(0);
    expect(ringed(elements)).toEqual([0]);
    expect(model.handleKey('ArrowUp')).toBe(true);
    expect(model.engaged()).toBe(false);
  });

  it('resync clamps the index and re-rings after the ringed button unmounted', () => {
    let elements = asElements(3);
    const model = createContentFocusModel(() => elements);
    model.handleKey('ArrowDown'); // engage at 0
    model.handleKey('ArrowRight'); // 1
    model.handleKey('ArrowRight'); // 2 (the Retry button)
    elements = asElements(2); // retry -> loading: ringed button gone
    model.resync();
    expect(model.engaged()).toBe(true);
    expect(model.index()).toBe(1);
    expect(ringed(elements)).toEqual([1]);
  });

  it('resync disengages when the content list emptied', () => {
    let elements = asElements(2);
    const model = createContentFocusModel(() => elements);
    model.handleKey('ArrowDown');
    elements = [];
    model.resync();
    expect(model.engaged()).toBe(false);
    expect(model.index()).toBe(0);
  });

  it('resync is inert while the nav ring owns the d-pad', () => {
    const elements = asElements(2);
    const model = createContentFocusModel(() => elements);
    model.resync();
    expect(ringed(elements)).toEqual([]);
    expect(model.engaged()).toBe(false);
  });
});

describe('content-focus engagement notifications', () => {
  it('notifies on engage and disengage; unsubscribe stops updates', () => {
    const elements = asElements(2);
    const model = createContentFocusModel(() => elements);
    const seen: boolean[] = [];
    const unsubscribe = model.onEngagementChange((engaged) => {
      seen.push(engaged);
    });
    model.handleKey('ArrowDown'); // engage
    model.handleKey('ArrowUp'); // disengage (Up from the first element)
    model.handleKey('ArrowDown'); // engage again
    model.reset(); // disengage
    expect(seen).toEqual([true, false, true, false]);
    unsubscribe();
    model.handleKey('ArrowDown');
    expect(seen.length).toBe(4);
  });
});

describe('content-focus scroll hook', () => {
  it('passes every newly ringed element to the scroll hook', () => {
    const elements = asElements(3);
    const scrolled: Array<HTMLElement | undefined> = [];
    const model = createContentFocusModel(() => elements, (el) => {
      scrolled.push(el);
    });
    model.handleKey('ArrowDown'); // ring 0
    model.handleKey('ArrowRight'); // ring 1
    expect(scrolled).toEqual([elements[0], elements[1]]);
  });

  it('scrolls the re-ringed element after resync', () => {
    let elements = asElements(2);
    const scrolled: Array<HTMLElement | undefined> = [];
    const model = createContentFocusModel(() => elements, (el) => {
      scrolled.push(el);
    });
    model.handleKey('ArrowDown'); // ring 0
    elements = asElements(1);
    model.resync();
    expect(scrolled[scrolled.length - 1]).toBe(elements[0]);
  });
});

describe('content-focus return-to-nav hook (third-round finding)', () => {
  it('restores the nav target when Up from the first element disengages', () => {
    const elements = asElements(3);
    let returns = 0;
    const model = createContentFocusModel(() => elements, undefined, () => {
      returns += 1;
    });
    model.handleKey('ArrowDown'); // engage at 0
    expect(returns).toBe(0);
    expect(model.handleKey('ArrowUp')).toBe(true); // disengage
    expect(returns).toBe(1);
    expect(model.engaged()).toBe(false);
  });

  it('stays silent while the content scope owns the d-pad', () => {
    const elements = asElements(3);
    let returns = 0;
    const model = createContentFocusModel(() => elements, undefined, () => {
      returns += 1;
    });
    model.handleKey('ArrowDown'); // engage
    model.handleKey('ArrowDown'); // move
    model.handleKey('ArrowRight'); // wrap
    model.handleKey('Enter'); // activate
    expect(returns).toBe(0);
  });

  it('restores the nav target when the content list empties mid-scope', () => {
    let elements = asElements(2);
    let returns = 0;
    const model = createContentFocusModel(() => elements, undefined, () => {
      returns += 1;
    });
    model.handleKey('ArrowDown'); // engage at 0
    elements = [];
    expect(model.handleKey('ArrowUp')).toBe(true); // empty list: disengage
    expect(returns).toBe(1);
    expect(model.engaged()).toBe(false);
  });

  it('restores the nav target when resync disengages', () => {
    let elements = asElements(2);
    let returns = 0;
    const model = createContentFocusModel(() => elements, undefined, () => {
      returns += 1;
    });
    model.handleKey('ArrowDown'); // engage at 0
    elements = [];
    model.resync();
    expect(returns).toBe(1);
    expect(model.engaged()).toBe(false);
  });

  it('keeps reset() silent (a route change re-focuses the nav itself)', () => {
    const elements = asElements(2);
    let returns = 0;
    const model = createContentFocusModel(() => elements, undefined, () => {
      returns += 1;
    });
    model.handleKey('ArrowDown'); // engage
    model.reset(); // route change: the catalog unmounts, no scroll
    expect(model.engaged()).toBe(false);
    expect(returns).toBe(0);
  });
});

describe('navScrollOffset (fourth-round finding)', () => {
  it('lands the nav below the fixed overlays when it is above the viewport', () => {
    // Nav at -300..-236 with overlays covering 0..102: scroll up until
    // the nav top sits at overlayBottom + 8 (110), not at the viewport
    // top where the fixed header/tabs would hide it.
    expect(navScrollOffset(-300, -236, 102, 720)).toBe(-410);
  });

  it('keeps the viewport-top behavior without overlays', () => {
    // overlayBottom 0 (no catalog overlays): the nav lands 8px below the
    // viewport top, exactly like the third-round behavior.
    expect(navScrollOffset(-50, 14, 0, 720)).toBe(-58);
  });

  it('does nothing when the nav is already visible below the overlays', () => {
    expect(navScrollOffset(110, 174, 102, 720)).toBe(0);
    expect(navScrollOffset(118, 182, 102, 720)).toBe(0);
  });

  it('scrolls down when the nav sits below the viewport', () => {
    expect(navScrollOffset(700, 764, 0, 720)).toBe(52);
  });
});