/**
 * App shell — UI flow from the Penpot «OMP Mobile» boards (2026-12-25):
 * Splash (logo only) -> TorrServer (option A: search / manual / account) ->
 * Home; the auth modal opens for instances that need a key. Backend wiring
 * (mDNS bridge, TorrServer connect, account binding) is separate tasks.
 * Task 14: the App composition root wires discovery (createWiredMobileDiscovery
 * + the task 9 mDNS provider), backend-auth (createBackendAuth) and the WiFi
 * bindings (createNetworkBindings), and subscribes to SSID changes: every
 * change goes through the trailing-edge debouncer into resolveNetworkSwitch
 * (task 7 truth table) - `auto-switch` selects the bound source and opens
 * Home, `show-screen` opens the TorrServer screen (fail-closed). Device smoke
 * (plan R15) stays reachable in __DEV__ builds only.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import type { SecretStore } from '@omp/torrserver';
import { AuthModal } from '../ui/AuthModal';
import { HomeScreen } from '../ui/HomeScreen';
import { SplashScreen } from '../ui/SplashScreen';
import { TorrServerScreen } from '../ui/TorrServerScreen';
import { colors } from '../ui/tokens';
import { createAppStorage } from '../data/app-storage';
import { getCurrentSsid, watchSsid, type SsidWatcher } from '../platform/wifi';
import type { StorageLike } from '../services/backendAuth';
import { createBackendAuth, type BackendAuth } from '../services/backendAuth';
import {
  NETWORK_BINDINGS_KEY,
  createNetworkBindings,
  type NetworkBindings,
} from '../services/networkBindings';
import { createSwitchDebouncer, resolveNetworkSwitch } from '../services/networkSwitch';
import {
  TORRSERVER_ACTIVE_STORAGE_KEY,
  TORRSERVER_SOURCES_STORAGE_KEY,
  createWiredMobileDiscovery,
  type MobileDiscovery,
} from '../services/torrserverDiscovery';
import { saveCredentialsAndRetry } from '../services/torrserverTrustFlow';
import {
  runLifecycleSmoke,
  runRestoreSmoke,
  runSustainedSmoke,
  type SmokeReport,
} from './device-smoke';

type Screen = 'splash' | 'torr' | 'home';

interface AuthTarget {
  sourceId: string;
  label: string;
}

/** Task 14 composition bundle shared by the screen props and the SSID
 * resolver: backend-auth client, WiFi bindings and the wired discovery. */
interface Wiring {
  auth: BackendAuth;
  bindings: NetworkBindings;
  discovery: MobileDiscovery;
}

export function App() {
  const [screen, setScreen] = useState<Screen>('splash');
  const [authTarget, setAuthTarget] = useState<AuthTarget | null>(null);
  const [report, setReport] = useState<SmokeReport | null>(null);
  const [smokeRunning, setSmokeRunning] = useState(false);

  // Task 13 wiring seams (the task 16 composition root may replace the
  // internals): lazy + cached, so App loads without the platform secure store
  // (react-native-keychain) and the credential/trust flows never dead-end
  // silently. Task 14 adds the bindings key to the storage preload.
  const storageRef = useRef<StorageLike | null>(null);
  const secretsRef = useRef<SecretStore | null>(null);

  const ensureStorage = useCallback(async (): Promise<StorageLike> => {
    if (storageRef.current !== null) return storageRef.current;
    const storage = await createAppStorage([
      TORRSERVER_SOURCES_STORAGE_KEY,
      TORRSERVER_ACTIVE_STORAGE_KEY,
      NETWORK_BINDINGS_KEY,
    ]);
    storageRef.current = storage;
    return storage;
  }, []);

  const ensureSecrets = useCallback(async (): Promise<SecretStore> => {
    if (secretsRef.current !== null) return secretsRef.current;
    const { createSecureSecretStore } = await import('../platform/secureStore');
    const secrets = await createSecureSecretStore();
    secretsRef.current = secrets;
    return secrets;
  }, []);

  // Task 14 composition: one lazily-built bundle shared by the screen props
  // (discovery/auth/bindings) and the SSID auto-switch resolver. The mDNS
  // provider (task 9) slots in as an extra provider; the dynamic import keeps
  // react-native-keychain out of the load path until first use.
  const wiringRef = useRef<Wiring | null>(null);
  const [wiring, setWiring] = useState<Wiring | null>(null);

  const ensureWiring = useCallback(async (): Promise<Wiring> => {
    if (wiringRef.current !== null) return wiringRef.current;
    const [storage, secrets] = await Promise.all([ensureStorage(), ensureSecrets()]);
    const auth = createBackendAuth(storage, secrets);
    const bindings = createNetworkBindings(storage);
    const { createNsdProvider } = await import('../platform/nsd');
    const discovery = await createWiredMobileDiscovery({
      auth,
      storage,
      secrets,
      extraProviders: [createNsdProvider()],
    });
    const wired: Wiring = { auth, bindings, discovery };
    wiringRef.current = wired;
    return wired;
  }, [ensureStorage, ensureSecrets]);

  // Preload the wiring so the screen sections activate; a failure (e.g. the
  // platform secure store is unavailable) leaves the screen inert - the
  // binding/auto-switch paths stay fail-closed (TorrServer screen shown).
  useEffect(() => {
    let cancelled = false;
    void ensureWiring()
      .then((wired) => {
        if (!cancelled) setWiring(wired);
      })
      .catch(() => {
        // fail-safe: sections stay hidden.
      });
    return () => {
      cancelled = true;
    };
  }, [ensureWiring]);

  // Task 14: SSID listener -> debounced auto-switch (task 7 truth table).
  // `auto-switch` selects the bound source and opens Home; `show-screen`
  // opens the TorrServer screen; `keep` is a no-op. The debouncer swallows a
  // rejected run and dispose() clears a pending switch at teardown (task 7
  // review carry); the watcher unsubscribe races the permission grant.
  const [currentSsid, setCurrentSsid] = useState<string | null | undefined>(undefined);

  useEffect(() => {
    const debounced = createSwitchDebouncer(1500);
    let watcher: SsidWatcher | null = null;
    let cancelled = false;
    void (async () => {
      const ssid = await getCurrentSsid();
      if (cancelled) return;
      setCurrentSsid(ssid);
      watcher = watchSsid((next) => {
        if (cancelled) return;
        setCurrentSsid(next);
        debounced(() => onSsidChange(next));
      });
    })();
    return () => {
      cancelled = true;
      watcher?.stop();
      debounced.dispose();
    };
  }, []);

  async function onSsidChange(ssid: string | null): Promise<void> {
    try {
      const { bindings, discovery } = await ensureWiring();
      const action = await resolveNetworkSwitch({ ssid, bindings, discovery });
      if (action.kind === 'auto-switch') {
        await discovery.select(action.sourceId);
        setScreen('home');
      } else if (action.kind === 'show-screen') {
        setScreen('torr');
      }
    } catch {
      // Fail-closed: a wiring/probe failure falls back to the TorrServer
      // screen (resolveNetworkSwitch already catches internally; this guards
      // the wiring resolution itself).
      setScreen('torr');
    }
  }

  // AuthModal submit (task 13): store credentials through the SecretStore
  // (secretRef only in persistence) and retry the connection; the modal
  // closes only on success (ADR-018: explicit user action).
  async function onAuthSubmit(username: string, password: string): Promise<boolean> {
    if (authTarget === null) return false;
    try {
      const [storage, secrets] = await Promise.all([ensureStorage(), ensureSecrets()]);
      const { createTrustFlowPlatform } = await import('../platform/trustFlowPlatform');
      const outcome = await saveCredentialsAndRetry(
        { storage, secrets, platform: createTrustFlowPlatform(secrets) },
        authTarget.sourceId,
        username,
        password,
      );
      if (outcome.status !== 'connected') return false;
      setAuthTarget(null);
      setScreen('home');
      return true;
    } catch {
      return false;
    }
  }

  useEffect(() => {
    if (screen !== 'splash') return;
    const timer = setTimeout(() => setScreen('torr'), 1800);
    return () => clearTimeout(timer);
  }, [screen]);

  if (screen === 'splash') return <SplashScreen />;

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      {screen === 'torr' ? (
        <TorrServerScreen
          onConnected={() => setScreen('home')}
          onRequireAuth={(sourceId, label) => setAuthTarget({ sourceId, label })}
          ensureStorage={ensureStorage}
          ensureSecrets={ensureSecrets}
          discovery={wiring?.discovery}
          auth={wiring?.auth}
          bindings={wiring?.bindings}
          currentSsid={currentSsid}
        />
      ) : (
        <HomeScreen />
      )}

      {authTarget !== null ? (
        <AuthModal
          serverLabel={authTarget.label}
          onSubmit={onAuthSubmit}
          onCancel={() => setAuthTarget(null)}
        />
      ) : null}

      {__DEV__ ? (
        <View style={styles.devRow}>
          {/* All three device smokes stay reachable behind __DEV__ (CodeRabbit
              PR #79): lifecycle, fastresume-after-relaunch restore, and the
              sustained-load window. */}
          <Pressable
            onPress={() => {
              if (smokeRunning) return;
              setSmokeRunning(true);
              void runLifecycleSmoke().then((report) => {
                setReport(report);
                setSmokeRunning(false);
              });
            }}
            hitSlop={8}
          >
            <Text style={styles.devLink}>
              {smokeRunning ? 'smoke: running...' : 'smoke'}
            </Text>
          </Pressable>
          <Pressable
            onPress={() => {
              if (smokeRunning) return;
              setSmokeRunning(true);
              void runRestoreSmoke().then((report) => {
                setReport(report);
                setSmokeRunning(false);
              });
            }}
            hitSlop={8}
          >
            <Text style={styles.devLink}>restore</Text>
          </Pressable>
          <Pressable
            onPress={() => {
              if (smokeRunning) return;
              setSmokeRunning(true);
              void runSustainedSmoke().then((report) => {
                setReport(report);
                setSmokeRunning(false);
              });
            }}
            hitSlop={8}
          >
            <Text style={styles.devLink}>sustained</Text>
          </Pressable>
          {report !== null ? (
            <Text style={styles.devStatus}>{report.ok ? 'smoke ok' : 'smoke FAIL'}</Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

const styles = {
  devRow: {
    position: 'absolute' as const,
    top: 48,
    right: 12,
    flexDirection: 'row' as const,
    gap: 8,
    alignItems: 'center' as const,
  },
  devLink: {
    color: colors.muted,
    fontSize: 10,
  },
  devStatus: {
    color: colors.muted,
    fontSize: 10,
  },
};