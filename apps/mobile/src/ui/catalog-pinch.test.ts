import { describe, expect, it } from 'vitest';
import { PINCH_IN, PINCH_SPREAD, pinchGridStep } from './catalog-pinch';

describe('pinchGridStep', () => {
  it('returns -1 (larger cards) when fingers spread', () => {
    expect(pinchGridStep(PINCH_SPREAD)).toBe(-1);
    expect(pinchGridStep(2)).toBe(-1);
  });

  it('returns +1 (smaller cards) when fingers pinch in', () => {
    expect(pinchGridStep(PINCH_IN)).toBe(1);
    expect(pinchGridStep(0.5)).toBe(1);
  });

  it('returns 0 inside the dead zone', () => {
    expect(pinchGridStep(1)).toBe(0);
    expect(pinchGridStep(PINCH_SPREAD - 0.01)).toBe(0);
    expect(pinchGridStep(PINCH_IN + 0.01)).toBe(0);
  });
});
