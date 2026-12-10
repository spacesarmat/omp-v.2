// Focus model tests (app shell plan Task 5). Pure index model: the TV
// top rail / d-pad navigation moves this index, the component only
// applies classes - no DOM in tests (owner decision: no DOM libraries).

import { describe, expect, it, vi } from 'vitest';
import { createFocusModel } from './focus';

describe('createFocusModel', () => {
  it('starts focused on the first item', () => {
    expect(createFocusModel(5).current()).toBe(0);
  });

  it('move shifts the index and notifies subscribers', () => {
    const model = createFocusModel(5);
    const seen: number[] = [];
    model.subscribe((index) => seen.push(index));
    model.move(1);
    expect(model.current()).toBe(1);
    expect(seen).toEqual([1]);
    model.move(-1);
    expect(model.current()).toBe(0);
    expect(seen).toEqual([1, 0]);
  });

  it('clamps at the edges when wrap is disabled', () => {
    const model = createFocusModel(3);
    model.move(-1);
    expect(model.current()).toBe(0);
    model.move(1);
    model.move(1);
    model.move(1);
    expect(model.current()).toBe(2);
  });

  it('wraps around when wrap is enabled', () => {
    const model = createFocusModel(3, { wrap: true });
    model.move(-1);
    expect(model.current()).toBe(2);
    model.move(1);
    expect(model.current()).toBe(0);
  });

  it('does not notify when the index does not change', () => {
    const model = createFocusModel(3);
    const fn = vi.fn();
    model.subscribe(fn);
    model.move(0);
    expect(fn).not.toHaveBeenCalled();
    model.move(-1);
    expect(fn).not.toHaveBeenCalled();
    model.move(1);
    expect(fn).toHaveBeenCalledTimes(1);
    model.move(1);
    expect(fn).toHaveBeenCalledTimes(2);
    model.move(1);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('an empty model is a safe no-op with current -1', () => {
    const model = createFocusModel(0);
    const fn = vi.fn();
    model.subscribe(fn);
    expect(model.current()).toBe(-1);
    model.move(1);
    expect(model.current()).toBe(-1);
    expect(fn).not.toHaveBeenCalled();
  });

  it('unsubscribe stops notifications', () => {
    const model = createFocusModel(5);
    const fn = vi.fn();
    const unsubscribe = model.subscribe(fn);
    model.move(1);
    unsubscribe();
    model.move(1);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});