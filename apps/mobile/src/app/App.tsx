/**
 * App shell — UI flow from the Penpot «OMP Mobile» boards (2026-12-25):
 * Splash (logo only) -> TorrServer (option A: search / manual / account) ->
 * Home; the auth modal opens for instances that need a key. Backend wiring
 * (mDNS bridge, TorrServer connect, account binding) is separate tasks.
 * Device smoke (plan R15) stays reachable in __DEV__ builds only.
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
import type { StorageLike } from '../services/backendAuth';
import {
  TORRSERVER_ACTIVE_STORAGE_KEY,
  TORRSERVER_SOURCES_STORAGE_KEY,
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

export function App() {
  const [screen, setScreen] = useState<Screen>('splash');
  const [authTarget, setAuthTarget] = useState<AuthTarget | null>(null);
  const [report, setReport] = useState<SmokeReport | null>(null);
  const [smokeRunning, setSmokeRunning] = useState(false);

  // Task 13 wiring seams (the task 16 composition root may replace the
  // internals): lazy + cached, so App loads without the platform secure store
  // (react-native-keychain) and the credential/trust flows never dead-end
  // silently.
  const storageRef = useRef<StorageLike | null>(null);
  const secretsRef = useRef<SecretStore | null>(null);

  const ensureStorage = useCallback(async (): Promise<StorageLike> => {
    if (storageRef.current !== null) return storageRef.current;
    const storage = await createAppStorage([
      TORRSERVER_SOURCES_STORAGE_KEY,
      TORRSERVER_ACTIVE_STORAGE_KEY,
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