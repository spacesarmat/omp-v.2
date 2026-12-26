/**
 * TurboModule Codegen spec for the native mDNS discovery provider (NsdManager).
 *
 * This file is the Codegen input (RN 0.89, New Architecture): the Android
 * build turns it into the abstract `NativeOmpNsdSpec` Java class that
 * `OmpNsdModule` extends (plan Task 9, ADR-033). The file-name rules are the
 * ones documented in NativeOmpTorrentEngine.ts: codegen's file filter only
 * accepts `Native*` spec files, the generated class name is derived from the
 * file name (`<name>Spec`), and the TurboModule registry name (`OmpNsd`, in
 * the `getEnforcing` call below) is independent of the file name. The spec
 * lives in the codegen `jsSrcsDir` (`src/platform/torrent-engine`, see
 * package.json codegenConfig); the task brief's `OmpNsdSpec.ts` name would be
 * rejected by the `Native*` filter, hence `NativeOmpNsd.ts` (deviation
 * documented in the task report).
 *
 * Wire format: one event per resolved announcement. The native module browses
 * `_torrserver._tcp`, resolves the DNS-SD service (host/port come from
 * NsdServiceInfo) and decodes the TXT records (`version=`, `path=`,
 * `https=<port>` per ADR-033 / upstream bonjour.go); empty TXT values are
 * dropped natively, so optional fields are absent rather than empty strings.
 * The JS wrapper (src/platform/nsd.ts) maps the payload onto
 * DiscoveredInstance (`source: 'mdns'`, `https := httpsPort announced`).
 */
import type { CodegenTypes, TurboModule } from 'react-native';
import { TurboModuleRegistry } from 'react-native';

/** One resolved mDNS announcement (native NsdManager -> JS). */
export interface NsdAnnouncement {
  /** DNS-SD instance name (NsdServiceInfo.serviceName). */
  instanceName: string;
  /** Resolved host address (NsdServiceInfo.host.hostName). */
  host: string;
  /** Resolved service port (NsdServiceInfo.port). */
  port: number;
  /** TXT `https=<port>`; absent when TorrServer does not announce HTTPS. */
  httpsPort?: string;
  /** TXT `version=`; absent when not announced. */
  version?: string;
  /** TXT `path=`; absent when not announced. */
  path?: string;
}

export interface Spec extends TurboModule {
  /** Starts browsing `_torrserver._tcp`; no-op when already browsing. */
  startBrowse(): void;
  /** Stops browsing; resolve callbacks of the stopped session are dropped. */
  stopBrowse(): void;
  /** Fired for every resolved announcement while browsing. */
  onInstanceFound?: CodegenTypes.EventEmitter<NsdAnnouncement>;
}

export default TurboModuleRegistry.getEnforcing<Spec>('OmpNsd');