/**
 * App shell — UI flow from the Penpot «OMP Mobile» boards (2026-12-25):
 * Splash (logo only) -> TorrServer (option A: search / manual / account) ->
 * Home; the auth modal opens for instances that need a key. Backend wiring
 * (mDNS bridge, TorrServer connect, account binding) is separate tasks.
 * Device smoke (plan R15) stays reachable in __DEV__ builds only.
 */
import { useEffect, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { AuthModal } from '../ui/AuthModal';
import { HomeScreen } from '../ui/HomeScreen';
import { SplashScreen } from '../ui/SplashScreen';
import { TorrServerScreen } from '../ui/TorrServerScreen';
import { colors } from '../ui/tokens';
import {
  runLifecycleSmoke,
  runRestoreSmoke,
  runSustainedSmoke,
  type SmokeReport,
} from './device-smoke';

type Screen = 'splash' | 'torr' | 'home';

export function App() {
  const [screen, setScreen] = useState<Screen>('splash');
  const [authOpen, setAuthOpen] = useState(false);
  const [report, setReport] = useState<SmokeReport | null>(null);
  const [smokeRunning, setSmokeRunning] = useState(false);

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
          onRequireAuth={() => setAuthOpen(true)}
        />
      ) : (
        <HomeScreen />
      )}

      {authOpen ? (
        <AuthModal
          serverLabel="TorrServer · 192.168.1.191:5665"
          onConnected={() => {
            setAuthOpen(false);
            setScreen('home');
          }}
          onCancel={() => setAuthOpen(false)}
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