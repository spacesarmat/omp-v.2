// SSID normalization (mobile, plan task 14). Pure helper shared by the
// platform WiFi wrapper (src/platform/wifi.ts) and its unit tests: Android
// reports the literal "<unknown ssid>" when the SSID is unavailable (no
// connection / permission denied) and WifiManager wraps the value in double
// quotes ("MyNetwork"), which the native module already strips - this helper
// is the JS-side defensive mirror. No react-native import: runs under the
// vitest node environment.

const UNKNOWN_SSID = '<unknown ssid>';

/** Normalizes a raw native SSID payload; null when unavailable. */
export function normalizeSsid(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^"+/, '').replace(/"+$/, '');
  if (trimmed === '' || trimmed === UNKNOWN_SSID) return null;
  return trimmed;
}