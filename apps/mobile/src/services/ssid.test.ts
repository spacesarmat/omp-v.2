// Task 14 pure-logic tests (vitest node env, no React rendering): the SSID
// normalization mirror used by the platform WiFi wrapper.

import { describe, expect, it } from 'vitest';
import { normalizeSsid } from './ssid';

describe('normalizeSsid', () => {
  it('keeps quotes untouched - the native module strips the wrapper pair (PR #85)', () => {
    // OmpWifiModule.normalizeSsid removes exactly ONE wrapper quote pair
    // before the bridge; a JS-side strip would double-strip and corrupt
    // legitimate SSIDs, so the mirror must not touch quotes at all.
    expect(normalizeSsid('"HomeNet"')).toBe('"HomeNet"');
    expect(normalizeSsid('  "Guest"  ')).toBe('  "Guest"  ');
  });

  it('keeps boundary whitespace distinct - binding keys stay faithful (PR #85 follow-up)', () => {
    // CodeRabbit thread 5058870544: " Home " and "Home" are different
    // networks; trimming collapsed them into one binding key.
    expect(normalizeSsid(' Home ')).toBe(' Home ');
    expect(normalizeSsid('Home')).toBe('Home');
    expect(normalizeSsid(' Home ')).not.toBe(normalizeSsid('Home'));
  });

  it('maps the Android unknown-SSID sentinel and blanks to null', () => {
    expect(normalizeSsid('<unknown ssid>')).toBeNull();
    expect(normalizeSsid('  <unknown ssid>  ')).toBeNull();
    expect(normalizeSsid('')).toBeNull();
    expect(normalizeSsid('   ')).toBeNull();
  });

  it('maps non-string payloads to null', () => {
    expect(normalizeSsid(undefined)).toBeNull();
    expect(normalizeSsid(null)).toBeNull();
    expect(normalizeSsid(42)).toBeNull();
    expect(normalizeSsid({})).toBeNull();
  });

  it('keeps a plain SSID unchanged', () => {
    expect(normalizeSsid('MyNetwork')).toBe('MyNetwork');
  });
});