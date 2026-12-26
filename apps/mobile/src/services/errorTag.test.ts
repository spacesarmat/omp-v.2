// errorTag tests (task 16 carry: task 13 review (6)) - the tag is a code or
// name ONLY, never a message (no request data / credentials-adjacent text).
import { describe, expect, it } from 'vitest';

import { TorrServerError } from '@omp/torrserver';

import { AuthError } from './backendAuth';
import { errorTag } from './errorTag';

describe('errorTag', () => {
  it('maps AuthError to its wire code', () => {
    expect(errorTag(new AuthError('auth error: invalid_code', 'invalid_code'))).toBe(
      'invalid_code',
    );
  });

  it('maps TorrServerError (and subclasses) to their contract code', () => {
    expect(errorTag(new TorrServerError('BAD_REQUEST', 'nope'))).toBe('BAD_REQUEST');
  });

  it('falls back to Error.name for plain errors', () => {
    expect(errorTag(new TypeError('boom'))).toBe('TypeError');
  });

  it('never leaks the message', () => {
    const tag = errorTag(new Error('secret context'));
    expect(tag).toBe('Error');
    expect(tag).not.toContain('secret');
  });

  it('maps non-error values to "unknown"', () => {
    expect(errorTag('nope')).toBe('unknown');
    expect(errorTag(null)).toBe('unknown');
    expect(errorTag(undefined)).toBe('unknown');
  });
});