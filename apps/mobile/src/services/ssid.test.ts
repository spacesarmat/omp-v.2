// Task 14 pure-logic tests (vitest node env, no React rendering): the SSID
// normalization mirror used by the platform WiFi wrapper.

import { describe, expect, it } from 'vitest';
import { normalizeSsid } from './ssid';

describe('normalizeSsid', () => {
  it('trims and strips the WifiManager double quotes', () => {
    expect(normalizeSsid('"HomeNet"')).toBe('HomeNet');
    expect(normalizeSsid('  "Guest"  ')).toBe('Guest');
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