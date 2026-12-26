/**
 * TurboModule Codegen spec for the native WiFi SSID provider (WifiManager).
 *
 * Codegen input (RN 0.89, New Architecture): the Android build turns it into
 * the abstract `NativeOmpWifiSpec` Java class that `OmpWifiModule` extends
 * (plan task 14). The file-name rules are the ones documented in
 * NativeOmpTorrentEngine.ts / NativeOmpNsd.ts: codegen's file filter only
 * accepts `Native*` spec files, the generated class name is derived from the
 * file name (`<name>Spec`), and the TurboModule registry name (`OmpWifi`, in
 * the `getEnforcing` call below) is independent of the file name. The spec
 * lives in the codegen `jsSrcsDir` (`src/platform/torrent-engine`, see
 * package.json codegenConfig).
 *
 * Dependency decision (task 14 DC, evidence in src/platform/wifi.ts header):
 * no npm WiFi library fits (legacy-bridge react-native-wifi-reborn has no
 * SSID-change event API; react-native-wifi is unmaintained since 2022), so
 * the native module is written in-repo following the OmpNsd precedent: the
 * JS wrapper (src/platform/wifi.ts) owns the permission flow and maps
 * denial / non-Android to `ssid === null`.
 *
 * Wire format: `getCurrentSsid` resolves with the quoted-stripped SSID or
 * null when unavailable ("<unknown ssid>", no connection, missing grant).
 * `onSsidChanged` fires on NETWORK_STATE_CHANGED while listening; the ssid
 * key is absent when the SSID is unavailable after the change.
 */
import type { CodegenTypes, TurboModule } from 'react-native';
import { TurboModuleRegistry } from 'react-native';

/** One SSID change event (native WifiManager -> JS). */
export interface SsidChangePayload {
  /** Current SSID; absent when unavailable after the change. */
  ssid?: string;
}

export interface Spec extends TurboModule {
  /** Current SSID, quotes stripped; null when unavailable. */
  getCurrentSsid(): Promise<string | null>;
  /** Starts listening for network-state changes; no-op when already on. */
  startListening(): void;
  /** Stops listening; unregister best-effort. */
  stopListening(): void;
  /** Fired for every network-state change while listening. */
  onSsidChanged?: CodegenTypes.EventEmitter<SsidChangePayload>;
}

export default TurboModuleRegistry.getEnforcing<Spec>('OmpWifi');