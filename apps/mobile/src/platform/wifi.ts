// Native WiFi SSID provider (mobile, plan task 14). JS wrapper around the
// OmpWifi TurboModule (WifiManager current-SSID + NETWORK_STATE_CHANGED
// bridge, see ./torrent-engine/NativeOmpWifi.ts).
//
// Dependency decision (DC, evaluated 2026-12-26; repo rule: a new JS
// dependency only when the DC passes):
// - react-native-wifi-reborn v4.14.1 (npm view 2026-12-26: published
//   2026-12-03, ISC, peerDep react-native >= 0.13, repo
//   JuanSeBestia/react-native-wifi-reborn): src/index.js is a legacy
//   `NativeModules` bridge module (`const { WifiManager } = NativeModules`),
//   RNWifiModule.java registers scan receivers per-call (e.g. line ~1089,
//   SCAN_RESULTS_AVAILABLE_ACTION) and exposes NO event emitter / SSID-change
//   API - task 14 needs change events, so it cannot satisfy the brief. Its
//   manifest also pulls CHANGE_WIFI_STATE / CHANGE_NETWORK_STATE and lacks
//   ACCESS_FINE_LOCATION / NEARBY_WIFI_DEVICES declarations. Rejected.
// - react-native-wifi v1.0.1 (npm view: last publish 2022-05-15):
//   unmaintained for 4+ years. Rejected.
// Decision: in-repo native TurboModule following the OmpNsd /
// OmpTorrentEngine precedent - only the needed surface (current SSID +
// change event), permission flow owned by this wrapper, no new dependency.
//
// Permission flow (owner ruling Q6=b, brief step 1): Android full SSID via
// WifiManager. API < 33: ACCESS_FINE_LOCATION (connectionInfo.ssid is
// location-sensitive). API 33+ (Greptile PR #85 F11): NEARBY_WIFI_DEVICES +
// ACCESS_FINE_LOCATION - the official flowchart says neverForLocation
// NEARBY suffices on 13+, but Samsung OEM builds (device-confirmed: Galaxy
// S21, Android 13+) still withhold the SSID without location, so both are
// requested sequentially (fail-closed if either is denied). Denial,
// non-Android, or a native failure degrades to `ssid === null` (bindings off,
// manual selection still works - plan acceptance).

import { PermissionsAndroid, Platform } from 'react-native';
import type { EventSubscription } from 'react-native';
import { normalizeSsid } from '../services/ssid';
import NativeOmpWifi from './torrent-engine/NativeOmpWifi';

const PERMISSION_TITLE = 'Show your network name';
// Honest wording (Greptile PR #85 F11): on Android 13+ the flow also asks
// for location, so the old "No location data is used or collected" claim is
// no longer accurate.
const PERMISSION_MESSAGE =
  'OMP reads the name of the WiFi network you are connected to, so it can reopen your TorrServer source when you switch networks. On Android 13+ it may also ask for location permission: some manufacturers (e.g. Samsung) withhold the network name without it. OMP does not use or store location data.';

/** One runtime request: pre-checked, explained, granted -> true. */
// Permission literal union derived from the installed RN typings (RN 0.89
// types_generated PermissionsAndroid.request) - no import guessing.
type AndroidPermission = Parameters<typeof PermissionsAndroid.request>[0];

async function requestRuntimePermission(
  permission: AndroidPermission,
): Promise<boolean> {
  if (await PermissionsAndroid.check(permission)) return true;
  const status = await PermissionsAndroid.request(permission, {
    title: PERMISSION_TITLE,
    message: PERMISSION_MESSAGE,
    buttonNegative: 'Not now',
    buttonPositive: 'Allow',
  });
  return status === PermissionsAndroid.RESULTS.GRANTED;
}

/**
 * Runtime-permission gate for the SSID read. True when the SSID may be read:
 * non-Android -> false (no native module), API 33+ -> NEARBY_WIFI_DEVICES and
 * ACCESS_FINE_LOCATION both granted (F11: OEM SSID withholding), API < 33 ->
 * ACCESS_FINE_LOCATION. All requests carry the explanation above.
 *
 * Task 16 carry (task 14 review): dedupe - getCurrentSsid() AND watchSsid()
 * call this at startup, so a module-level cache resolves the pair from ONE
 * permission flow (no double dialog). A granted/denied outcome is cached for
 * the session; a rejected request clears the cache so a transient failure
 * stays retryable.
 */
let permissionCache: Promise<boolean> | null = null;

export function ensureWifiPermission(): Promise<boolean> {
  if (Platform.OS !== 'android') return Promise.resolve(false);
  if (permissionCache === null) {
    permissionCache = (async () => {
      if (Platform.Version >= 33) {
        // Greptile PR #85 F11: sequential NEARBY -> LOCATION, fail-closed if
        // either is denied (the SSID stays withheld on the OEM path without
        // location, so a location denial must not report "granted").
        const nearbyGranted = await requestRuntimePermission(
          PermissionsAndroid.PERMISSIONS.NEARBY_WIFI_DEVICES,
        );
        if (!nearbyGranted) return false;
        return requestRuntimePermission(PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION);
      }
      return requestRuntimePermission(PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION);
    })();
    permissionCache.catch(() => {
      // Transient request failure: drop the cache so the next call retries.
      permissionCache = null;
    });
  }
  return permissionCache;
}

/**
 * Current SSID; null when unavailable (non-Android, permission denied, no
 * connection, native failure). Never throws.
 */
export async function getCurrentSsid(): Promise<string | null> {
  if (Platform.OS !== 'android') return null;
  try {
    if (!(await ensureWifiPermission())) return null;
    return normalizeSsid(await NativeOmpWifi.getCurrentSsid());
  } catch {
    return null;
  }
}

/** Active SSID listener; `stop()` unsubscribes and stops the native receiver. */
export interface SsidWatcher {
  stop(): void;
}

/**
 * Starts the SSID-change listener after the permission gate; every payload
 * goes through normalizeSsid (denial / unavailable -> null). A stop() that
 * races the async permission grant still wins: nothing is subscribed after
 * the stop.
 */
export function watchSsid(onSsid: (ssid: string | null) => void): SsidWatcher {
  if (Platform.OS !== 'android') return { stop: () => {} };
  let subscription: EventSubscription | null = null;
  let stopped = false;
  void (async () => {
    try {
      if (!(await ensureWifiPermission())) return;
      if (stopped) return;
      subscription =
        NativeOmpWifi.onSsidChanged?.((payload) => {
          onSsid(normalizeSsid(payload.ssid));
        }) ?? null;
      NativeOmpWifi.startListening();
    } catch {
      // Permission/native failure: no events fire; the UI keeps ssid null.
    }
  })();
  return {
    stop(): void {
      stopped = true;
      subscription?.remove();
      subscription = null;
      NativeOmpWifi.stopListening();
    },
  };
}