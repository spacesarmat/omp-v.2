// SSID normalization (mobile, plan task 14). Pure helper shared by the
// platform WiFi wrapper (src/platform/wifi.ts) and its unit tests: Android
// reports the literal "<unknown ssid>" when the SSID is unavailable (no
// connection / permission denied). WifiManager wraps the value in one double
// quote pair, which the native module (OmpWifiModule.kt normalizeSsid) strips
// before the bridge - this JS-side defensive mirror therefore must NOT strip
// quotes again (double-stripping corrupted legitimate SSIDs, CodeRabbit PR
// #85). CodeRabbit PR #85 follow-up (thread 5058870544): boundary whitespace
// is part of the SSID - " Home " and "Home" are different networks and must
// stay different binding keys - so the raw value is returned unchanged and
// only the sentinel/blank CHECK trims. No react-native import: runs under the
// vitest node environment.

const UNKNOWN_SSID = '<unknown ssid>';

/** Normalizes a raw native SSID payload; null when unavailable. */
export function normalizeSsid(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === UNKNOWN_SSID) return null;
  return raw;
}