/**
 * Minimal App screen — Phase 2 skeleton (audit §8, plan Task 2/3).
 * Diagnostics: OS version, Hermes engine flag, ajv smoke result.
 */
import { useEffect, useState } from 'react';
import { Platform, StyleSheet, Text, View } from 'react-native';
import { runAjvSmoke, type AjvSmokeResult } from '../smoke/ajv-smoke';

export function App() {
  const isHermes = Boolean(
    (globalThis as { HermesInternal?: unknown }).HermesInternal,
  );
  const [smoke, setSmoke] = useState<AjvSmokeResult | null>(null);

  useEffect(() => {
    const result = runAjvSmoke();
    console.log('[omp-smoke]', JSON.stringify(result));
    setSmoke(result);
  }, []);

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
});