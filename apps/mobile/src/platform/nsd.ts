// Native mDNS discovery provider (mobile, plan task 9, ADR-033): JS wrapper
// around the OmpNsd TurboModule (NsdManager browse/resolve bridge, see
// ./torrent-engine/NativeOmpNsd.ts). The native side browses
// `_torrserver._tcp`, resolves host/port and decodes the DNS-SD TXT records
// (`version=`, `path=`, `https=` per ADR-033); this wrapper maps each
// announcement onto @omp/torrserver's DiscoveredInstance contract
// (`source: 'mdns'`, `https := httpsPort announced`) and feeds
// DiscoveryService.start(onFound).
//
// Permission flow (brief step 3): NEARBY_WIFI_DEVICES is a runtime permission
// on Android 13+ (API 33); below 33 NsdManager needs no runtime grant, and on
// other platforms there is no native module at all. Denial (or non-Android)
// makes the provider a no-op - DiscoveryService simply receives no mDNS
// candidates; surfacing the denied state in the UI is task 11's job.
//
// Mapping mirrors modules/torrserver/src/discovery/backendProvider.ts
// toCandidate: host must be a non-empty string, port an integer in 1..65535,
// only announced TXT keys land in `txt`.

import { PermissionsAndroid, Platform } from 'react-native';
import type { EventSubscription } from 'react-native';
import type { DiscoveredInstance, DiscoveryProvider } from '@omp/torrserver';
import NativeOmpNsd, { type NsdAnnouncement } from './torrent-engine/NativeOmpNsd';

/**
 * Runtime-permission gate for NsdManager browsing. True when browsing may
 * start: non-Android -> false (no native module), API < 33 -> true (no
 * runtime permission exists), otherwise check/request NEARBY_WIFI_DEVICES.
 */
export async function ensureNsdPermission(): Promise<boolean> {
  if (Platform.OS !== 'android') return false;
  if (Platform.Version < 33) return true;
  const permission = PermissionsAndroid.PERMISSIONS.NEARBY_WIFI_DEVICES;
  if (await PermissionsAndroid.check(permission)) return true;
  const status = await PermissionsAndroid.request(permission, {
    title: 'Find devices on your network',
    message:
      'OMP scans for nearby TorrServer instances on your local network. No location data is used or collected.',
    buttonNegative: 'Not now',
    buttonPositive: 'Allow',
  });
  return status === PermissionsAndroid.RESULTS.GRANTED;
}

/** Creates the mDNS DiscoveryProvider; see the file header for the flow. */
export function createNsdProvider(): DiscoveryProvider {
  let subscription: EventSubscription | null = null;
  let browsing = false;
  // CodeRabbit PR #85: generation counter - stop() supersedes any start still
  // awaiting the runtime permission prompt (the prompt can resolve AFTER
  // stop, which would otherwise leave browsing active with no owner). A
  // concurrent start collapsing on the `browsing` flag keeps the
  // subscribe/startBrowse pair single.
  let generation = 0;

  return {
    async start(onFound: (c: DiscoveredInstance) => void): Promise<void> {
      if (browsing) return;
      const startGen = generation;
      if (!(await ensureNsdPermission())) return; // denied -> no-op (task 11 hint)
      // Re-check after the permission await: a stop() during the prompt
      // bumped the generation (this start is superseded), or a concurrent
      // start already began browsing (subscribe once only).
      if (startGen !== generation || browsing) return;
      // Subscribe before browsing so early announcements are not missed.
      subscription = NativeOmpNsd.onInstanceFound?.((payload) => {
        const instance = toInstance(payload);
        if (instance) onFound(instance);
      }) ?? null;
      NativeOmpNsd.startBrowse();
      browsing = true;
    },
    async stop(): Promise<void> {
      generation += 1;
      subscription?.remove();
      subscription = null;
      if (browsing) {
        NativeOmpNsd.stopBrowse();
        browsing = false;
      }
    },
  };
}

/** Maps one native announcement; malformed entries drop (toCandidate parity). */
function toInstance(payload: NsdAnnouncement): DiscoveredInstance | null {
  if (typeof payload.host !== 'string' || payload.host.trim() === '') return null;
  if (typeof payload.port !== 'number' || !Number.isInteger(payload.port) || payload.port < 1 || payload.port > 65535) {
    return null;
  }
  const txt: DiscoveredInstance['txt'] = {};
  if (payload.version !== undefined) txt.version = payload.version;
  if (payload.path !== undefined) txt.path = payload.path;
  if (payload.httpsPort !== undefined) txt.httpsPort = payload.httpsPort;
  return {
    instanceName: payload.instanceName,
    host: payload.host,
    port: payload.port,
    https: payload.httpsPort !== undefined,
    txt,
    source: 'mdns',
  };
}