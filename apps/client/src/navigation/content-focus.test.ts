// Content-focus scope tests (CodeRabbit finding, PR #18): engagement,
// movement (clamp/wrap), ring bookkeeping and Enter activation. The
// element query is injected, so no DOM libraries are involved (owner
// decision); fake elements record attribute and click calls.

import { describe, expect, it } from 'vitest';
import { createContentFocusModel } from './content-focus';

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