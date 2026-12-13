/**
 * Minimal App screen — Phase 2 skeleton (audit §8, plan Task 2/3) extended
 * by the Task 15 device smoke (plan R15-1 / R15-2): the engine lifecycle
 * and the fastresume restore check run from buttons on this screen; every
 * step is logged as a `[omp-smoke]` JSON line (logcat: ReactNativeJS).
 * Diagnostics: OS version, Hermes engine flag, ajv smoke result.
 */
import { useEffect, useState } from 'react';
import {
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { runAjvSmoke, type AjvSmokeResult } from '../smoke/ajv-smoke';
import {
  runLifecycleSmoke,
  runRestoreSmoke,
  runSustainedSmoke,
  type SmokeReport,
} from './device-smoke';

type SmokeKind = 'lifecycle' | 'restore' | 'sustained';

export function App() {
  const isHermes = Boolean(
    (globalThis as { HermesInternal?: unknown }).HermesInternal,
  );
  const [smoke, setSmoke] = useState<AjvSmokeResult | null>(null);
  const [reports, setReports] = useState<Partial<Record<SmokeKind, SmokeReport>>>({});
  const [running, setRunning] = useState<SmokeKind | null>(null);

  useEffect(() => {
    const result = runAjvSmoke();
    console.log('[omp-smoke]', JSON.stringify(result));
    setSmoke(result);
  }, []);

  async function run(kind: SmokeKind): Promise<void> {
    if (running !== null) return;
    setRunning(kind);
    try {
      const report =
        kind === 'lifecycle'
          ? await runLifecycleSmoke()
          : kind === 'restore'
            ? await runRestoreSmoke()
            : await runSustainedSmoke();
      setReports((previous) => ({ ...previous, [kind]: report }));
    } finally {
      setRunning(null);
    }
  }

  return (
    <View style={styles.container}>
      <Text style={styles.title}>OMP Mobile</Text>
      <Text style={styles.diagnostic}>
        {`OS ${Platform.Version} | Hermes: ${isHermes ? 'yes' : 'no'}`}
      </Text>
      <Text style={styles.diagnostic}>
        {smoke === null
          ? 'ajv smoke: running...'
          : `ajv smoke: ${smoke.ok ? 'ok' : 'FAIL'} (${smoke.detail})`}
      </Text>

      <View style={styles.buttons}>
        <Pressable
          style={[styles.button, running === 'lifecycle' && styles.buttonDisabled]}
          disabled={running !== null}
          onPress={() => void run('lifecycle')}
        >
          <Text style={styles.buttonText}>
            {running === 'lifecycle' ? 'lifecycle: running...' : 'Run lifecycle smoke'}
          </Text>
        </Pressable>
        <Pressable
          style={[styles.button, running === 'restore' && styles.buttonDisabled]}
          disabled={running !== null}
          onPress={() => void run('restore')}
        >
          <Text style={styles.buttonText}>
            {running === 'restore' ? 'restore: running...' : 'Run restore smoke'}
          </Text>
        </Pressable>
        <Pressable
          style={[styles.button, running === 'sustained' && styles.buttonDisabled]}
          disabled={running !== null}
          onPress={() => void run('sustained')}
        >
          <Text style={styles.buttonText}>
            {running === 'sustained' ? 'sustained: running...' : 'Run sustained 5m'}
          </Text>
        </Pressable>
      </View>

      <ScrollView style={styles.results}>
        {(['lifecycle', 'restore', 'sustained'] as const).map((kind) => {
          const report = reports[kind];
          if (report === undefined) return null;
          return (
            <View key={kind} style={styles.report}>
              <Text style={styles.reportTitle}>
                {`${kind} smoke: ${report.ok ? 'OK' : 'FAIL'}`}
                {report.infoHash === undefined ? '' : ` (${report.infoHash})`}
              </Text>
              {report.steps.map((step) => (
                <Text key={`${kind}-${step.step}`} style={styles.step}>
                  {`${step.ok ? 'ok  ' : 'FAIL'} ${step.step} (${step.elapsedMs} ms)${
                    step.ok ? '' : ` — ${step.detail}`
                  }`}
                </Text>
              ))}
              {report.events.length > 0 && (
                <Text style={styles.step}>{`events: ${report.events
                  .map((event) => event.type.replace('torrent.engine.', ''))
                  .join(', ')}`}</Text>
              )}
              {report.error !== undefined && (
                <Text style={styles.stepError}>{report.error}</Text>
              )}
            </View>
          );
        })}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#101418',
  },
  title: {
    color: '#ffffff',
    fontSize: 24,
    fontWeight: '600',
  },
  diagnostic: {
    color: '#9aa4b2',
    marginTop: 8,
    fontSize: 14,
  },
  buttons: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    marginTop: 16,
    gap: 12,
  },
  button: {
    backgroundColor: '#1d4ed8',
    borderRadius: 8,
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  buttonDisabled: {
    backgroundColor: '#374151',
  },
  buttonText: {
    color: '#ffffff',
    fontSize: 14,
    fontWeight: '600',
  },
  results: {
    width: '100%',
    maxHeight: 260,
    marginTop: 16,
    paddingHorizontal: 16,
  },
  report: {
    marginBottom: 12,
  },
  reportTitle: {
    color: '#ffffff',
    fontSize: 15,
    fontWeight: '600',
    marginBottom: 4,
  },
  step: {
    color: '#9aa4b2',
    fontSize: 12,
  },
  stepError: {
    color: '#f87171',
    fontSize: 12,
    marginTop: 4,
  },
});