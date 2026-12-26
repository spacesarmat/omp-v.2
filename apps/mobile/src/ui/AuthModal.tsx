/**
 * Auth modal — Penpot board «Auth modal / Mobile» (800,0): overlay
 * rgba(0,0,0,0.6), card 328x304 surface radius 12 at x16 y248 (owner
 * decision). Two fields (логин/пароль), Подключить + Отмена.
 * Task 13: the submit path is live — the parent binds onSubmit to the source
 * (saveCredentialsAndRetry: the password goes to the platform SecretStore
 * under an opaque secretRef and the source record keeps user+ref only;
 * ADR-018: credentials are stored only on this explicit user action).
 */
import { useState } from 'react';
import {
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { colors, fontSize, fontWeight, radius } from './tokens';
import { OmpButton, OmpInput } from './components';
import { DEFAULT_LANGUAGE, createTranslator } from '../i18n/i18n';

const t = createTranslator(DEFAULT_LANGUAGE);

interface Props {
  serverLabel: string;
  /** Explicit submit (ADR-018); resolves true when the connection succeeded. */
  onSubmit: (username: string, password: string) => Promise<boolean>;
  onCancel: () => void;
}

export function AuthModal({ serverLabel, onSubmit, onCancel }: Props) {
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  function submit() {
    if (busy) return;
    const username = login.trim();
    if (username === '' || password === '') return;
    setBusy(true);
    setError(false);
    void (async () => {
      const connected = await onSubmit(username, password);
      setBusy(false);
      if (!connected) setError(true);
    })();
  }

  return (
    // CodeRabbit PR #79: the fixed-height card hid the password field and
    // actions behind the keyboard (edge-to-edge window, adjustResize does
    // not resize it). KAV + a scrollable card keep every control reachable.
    <KeyboardAvoidingView
      style={styles.fill}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <View style={styles.overlay}>
        <ScrollView
          style={styles.scroll}
          contentContainerStyle={styles.scrollInner}
          keyboardShouldPersistTaps="handled"
        >
          <View style={styles.card}>
            <Text style={styles.title}>{t('auth.title')}</Text>
            <Text style={styles.subtitle}>{serverLabel}</Text>
            <OmpInput placeholder={t('auth.login.placeholder')} value={login} onChangeText={setLogin} />
            <OmpInput placeholder={t('auth.password.placeholder')} value={password} onChangeText={setPassword} secure />
            {error ? <Text style={styles.error}>{t('auth.error')}</Text> : null}
            <OmpButton
              label={busy ? t('auth.pending') : t('auth.submit')}
              onPress={submit}
            />
            <Pressable onPress={onCancel} style={styles.cancel}>
              <Text style={styles.cancelText}>{t('auth.cancel')}</Text>
            </Pressable>
          </View>
        </ScrollView>
      </View>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  fill: {
    ...StyleSheet.absoluteFill,
  },
  overlay: {
    flex: 1,
    backgroundColor: colors.overlay,
  },
  scroll: {
    flex: 1,
  },
  scrollInner: {
    flexGrow: 1,
    justifyContent: 'flex-start',
  },
  card: {
    marginTop: 248,
    marginHorizontal: 16,
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    padding: 16,
    gap: 12,
  },
  title: {
    color: colors.text,
    fontSize: fontSize.xxl,
    fontWeight: fontWeight.bold,
    lineHeight: 19,
  },
  subtitle: {
    color: colors.muted,
    fontSize: fontSize.base,
    fontWeight: fontWeight.regular,
  },
  error: {
    color: colors.accent,
    fontSize: fontSize.base,
    lineHeight: 14,
  },
  cancel: {
    height: 44,
    backgroundColor: colors.bg,
    borderRadius: radius.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cancelText: {
    color: colors.muted,
    fontSize: fontSize.xl,
    fontWeight: fontWeight.semibold,
  },
});