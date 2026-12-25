/**
 * Auth modal — Penpot board «Auth modal / Mobile» (800,0): overlay
 * rgba(0,0,0,0.6), card 328x304 surface radius 12 at x16 y248 (owner
 * decision). Two fields (логин/пароль), Подключить + Отмена.
 */
import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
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
    <View style={styles.overlay}>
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
    </View>
  );
}

const styles = StyleSheet.create({
  overlay: {
    ...StyleSheet.absoluteFill,
    backgroundColor: colors.overlay,
    justifyContent: 'flex-start',
  },
  card: {
    marginTop: 248,
    marginHorizontal: 16,
    height: 304,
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