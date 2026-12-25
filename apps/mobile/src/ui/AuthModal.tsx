/**
 * Auth modal — Penpot board «Auth modal / Mobile» (800,0): overlay
 * rgba(0,0,0,0.6), card 328x304 surface radius 12 at x16 y248 (owner
 * decision). Two fields (логин/пароль), Подключить + Отмена.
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

interface Props {
  serverLabel: string;
  onConnected: () => void;
  onCancel: () => void;
}

export function AuthModal({ serverLabel, onConnected, onCancel }: Props) {
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');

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
            <Text style={styles.title}>Требуется авторизация</Text>
            <Text style={styles.subtitle}>{serverLabel}</Text>
            <OmpInput placeholder="логин" value={login} onChangeText={setLogin} />
            <OmpInput placeholder="пароль" value={password} onChangeText={setPassword} secure />
            <OmpButton label="Подключить" onPress={onConnected} />
            <Pressable onPress={onCancel} style={styles.cancel}>
              <Text style={styles.cancelText}>Отмена</Text>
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