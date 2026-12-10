// Platform module tests (app shell plan Task 1). Pure functions only: no
// DOM, no window - the ?platform= query string is passed in as a string so
// the gate logic stays unit-testable (client TZ: one bundle, no template
// forks).

import { describe, expect, it } from 'vitest';
import { getAdapter, parsePlatform } from './platform';

describe('parsePlatform', () => {
  it('accepts mobile, desktop and tv from the query string', () => {
    expect(parsePlatform('?platform=mobile')).toBe('mobile');
    expect(parsePlatform('?platform=desktop')).toBe('desktop');
    expect(parsePlatform('?platform=tv')).toBe('tv');
  });

  it('accepts the query string without the leading "?"', () => {
    expect(parsePlatform('platform=tv')).toBe('tv');
  });

  it('falls back to mobile for unknown, empty or missing values', () => {
    expect(parsePlatform('?platform=watch')).toBe('mobile');
    expect(parsePlatform('?platform=')).toBe('mobile');
    expect(parsePlatform('')).toBe('mobile');
    expect(parsePlatform('?other=1')).toBe('mobile');
  });
});

describe('getAdapter', () => {
  it('maps each platform to its input mode and nav layout', () => {
    expect(getAdapter('mobile')).toEqual({
      input: 'touch',
      navLayout: 'bottom-bar',
    });
    expect(getAdapter('desktop')).toEqual({
      input: 'pointer-keyboard',
      navLayout: 'side-bar',
    });
    expect(getAdapter('tv')).toEqual({
      input: 'd-pad',
      navLayout: 'top-rail',
    });
  });
});