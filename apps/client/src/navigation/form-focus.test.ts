// Form-focus scope tests (CodeRabbit finding, PR #68): Enter activation must
// focus text-like controls — a synthetic click() does not move DOM focus, so
// without an explicit focus() the remote could never fill a field — while
// buttons keep click() activation. Also pins the setQuery ring bookkeeping
// (the scope disengages and clears both the previous and the incoming rings
// on a step/screen change, so a still-mounted or reused control cannot keep
// a stale ring). The element query is
// injected, so no DOM libraries are involved (owner decision); fake elements
// record attribute, focus and click calls.

import { describe, expect, it } from 'vitest';
import { createFormFocusModel } from './form-focus';

interface FakeElement {
  tagName: string;
  type?: string;
  attrs: Record<string, string>;
  clicks: number;
  focuses: number;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  getAttribute(name: string): string | null;
  click(): void;
  focus(): void;
}

function fakeControl(tagName: string, type?: string): FakeElement {
  return {
    tagName,
    type,
    attrs: {},
    clicks: 0,
    focuses: 0,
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
    focus() {
      this.focuses += 1;
    },
  };
}

function asElements(count: number): HTMLElement[] {
  const out: HTMLElement[] = [];
  for (let i = 0; i < count; i += 1) {
    out.push(fakeControl('BUTTON') as unknown as HTMLElement);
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

function asHTMLElement(el: FakeElement): HTMLElement {
  return el as unknown as HTMLElement;
}

describe('form-focus Enter activation', () => {
  it('focuses a text input instead of clicking it', () => {
    const input = fakeControl('INPUT', 'text');
    const model = createFormFocusModel(() => [asHTMLElement(input)]);
    model.handleKey('ArrowDown'); // engage, ring index 0
    expect(model.handleKey('Enter')).toBe(true);
    expect(input.focuses).toBe(1);
    expect(input.clicks).toBe(0);
  });

  it('focuses an email input', () => {
    const input = fakeControl('INPUT', 'email');
    const model = createFormFocusModel(() => [asHTMLElement(input)]);
    model.handleKey('ArrowDown');
    model.handleKey('Enter');
    expect(input.focuses).toBe(1);
    expect(input.clicks).toBe(0);
  });

  it('focuses a textarea', () => {
    const area = fakeControl('TEXTAREA');
    const model = createFormFocusModel(() => [asHTMLElement(area)]);
    model.handleKey('ArrowDown');
    model.handleKey('Enter');
    expect(area.focuses).toBe(1);
    expect(area.clicks).toBe(0);
  });

  it('keeps click activation for a button', () => {
    const button = fakeControl('BUTTON');
    const model = createFormFocusModel(() => [asHTMLElement(button)]);
    model.handleKey('ArrowDown');
    expect(model.handleKey('Enter')).toBe(true);
    expect(button.clicks).toBe(1);
    expect(button.focuses).toBe(0);
  });

  it('keeps click activation for a button-like input', () => {
    const input = fakeControl('INPUT', 'button');
    const model = createFormFocusModel(() => [asHTMLElement(input)]);
    model.handleKey('ArrowDown');
    model.handleKey('Enter');
    expect(input.clicks).toBe(1);
    expect(input.focuses).toBe(0);
  });

  it('falls through to the nav handler when disengaged', () => {
    const input = fakeControl('INPUT', 'text');
    const model = createFormFocusModel(() => [asHTMLElement(input)]);
    expect(model.handleKey('Enter')).toBe(false);
    expect(input.focuses).toBe(0);
    expect(input.clicks).toBe(0);
  });
});

describe('form-focus setQuery', () => {
  it('disengages and clears the previous ring', () => {
    const elements = asElements(3);
    const model = createFormFocusModel(() => elements);
    model.handleKey('ArrowDown'); // engaged, ring at 0
    expect(ringed(elements)).toEqual([0]);
    model.setQuery(() => elements);
    expect(model.engaged()).toBe(false);
    expect(model.index()).toBe(0);
    expect(ringed(elements)).toEqual([]);
  });

  it('clears the incoming query too when a step change reuses a control node', () => {
    // LoginScreen email -> code: the unkeyed Send Code button is reused as
    // Verify, so the old query no longer lists it (its ref moved to the other
    // closure) while the new query does. Clearing only the old query would
    // leave a stale data-tv-focus ring on the reused node (CodeRabbit
    // finding, PR #68): the TV ring rule would then draw a second outline
    // while the nav ring owns the d-pad.
    const serverUrl = fakeControl('INPUT', 'text') as unknown as HTMLElement;
    const save = fakeControl('BUTTON') as unknown as HTMLElement;
    const reused = fakeControl('BUTTON') as unknown as HTMLElement;
    const all = [serverUrl, save, reused];
    let includeReused = true;
    const model = createFormFocusModel(() =>
      includeReused ? all : [serverUrl, save],
    );
    model.handleKey('ArrowDown'); // ring 0
    model.handleKey('ArrowDown'); // ring 1
    model.handleKey('ArrowDown'); // ring 2 = reused node
    expect(ringed(all)).toEqual([2]);
    includeReused = false; // old closure now excludes the reused node
    model.setQuery(() => all);
    expect(model.engaged()).toBe(false);
    expect(model.index()).toBe(0);
    expect(ringed(all)).toEqual([]);
  });

  it('starts disengaged (the nav ring owns the d-pad)', () => {
    const model = createFormFocusModel(() => asElements(3));
    expect(model.engaged()).toBe(false);
  });
});

describe('form-focus overlay scope', () => {
  it('engages on demand with the requested control ringed', () => {
    const elements = asElements(2);
    const model = createFormFocusModel(() => elements);
    const transitions: boolean[] = [];
    model.onEngagementChange((engaged) => {
      transitions.push(engaged);
    });
    model.engage(1);
    expect(model.engaged()).toBe(true);
    expect(model.index()).toBe(1);
    expect(ringed(elements)).toEqual([1]);
    expect(transitions).toEqual([true]);
  });

  it('clamps the engage index to the control list', () => {
    const elements = asElements(2);
    const model = createFormFocusModel(() => elements);
    model.engage(9);
    expect(model.index()).toBe(1);
    expect(ringed(elements)).toEqual([1]);
    model.engage(-1);
    expect(model.index()).toBe(0);
    expect(ringed(elements)).toEqual([0]);
  });

  it('keeps the scope engaged on ArrowUp while locked', () => {
    // CodeRabbit PR #69 round 4: the backup overlay must keep the d-pad on
    // Close while Up/Down scroll the backup content, never disengage to Shell.
    const elements = asElements(2);
    const model = createFormFocusModel(() => elements);
    const transitions: boolean[] = [];
    model.onEngagementChange((engaged) => {
      transitions.push(engaged);
    });
    model.setLocked(true);
    model.engage(0);
    expect(model.handleKey('ArrowUp')).toBe(true);
    expect(model.engaged()).toBe(true);
    expect(model.index()).toBe(0);
    expect(ringed(elements)).toEqual([0]);
    expect(transitions).toEqual([true]);
  });

  it('disengages on ArrowUp from the first control when unlocked', () => {
    const elements = asElements(2);
    const model = createFormFocusModel(() => elements);
    model.engage(0);
    expect(model.handleKey('ArrowUp')).toBe(true);
    expect(model.engaged()).toBe(false);
    expect(ringed(elements)).toEqual([]);
  });
});
