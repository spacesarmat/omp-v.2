/**
 * Shared mobile UI primitives from the Penpot boards: yellow primary button
 * (fill #F5B700, text #101115) and outlined input (border #F5B700 1.5).
 * Geometry per board dump (2026-12-25, «OMP Mobile» Page 1).
 */
import { Pressable, Text, TextInput, View, StyleSheet } from 'react-native';
import { colors, fontSize, fontWeight, radius } from './tokens';

interface ButtonProps {
  label: string;
  onPress?: () => void;
  /** Forwarded to Pressable (e.g. HeroCarousel's gesture-pause contract). */
  onPressIn?: () => void;
  /** Forwarded to Pressable; RN fires it on release/cancel. */
  onPressOut?: () => void;
  variant?: 'primary' | 'ghost';
  radiusOverride?: number;
  padHorizontal?: number;
}

export function OmpButton({
  label,
  onPress,
  onPressIn,
  onPressOut,
  variant = 'primary',
  radiusOverride,
  padHorizontal,
}: ButtonProps) {
  return (
    <Pressable
      onPress={onPress}
      onPressIn={onPressIn}
      onPressOut={onPressOut}
      style={({ pressed }) => [
        styles.button,
        variant === 'ghost' ? styles.buttonGhost : null,
        { borderRadius: radiusOverride ?? radius.md },
        padHorizontal !== undefined ? { paddingHorizontal: padHorizontal } : null,
        pressed ? { opacity: 0.85 } : null,
      ]}
    >
      <Text
        numberOfLines={1}
        style={[styles.buttonText, variant === 'ghost' ? styles.buttonTextGhost : null]}
      >
        {label}
      </Text>
    </Pressable>
  );
}

interface InputProps {
  placeholder: string;
  value: string;
  onChangeText: (text: string) => void;
  secure?: boolean;
  onClear?: () => void;
  /** Screen-reader label; used to carry validation feedback on inputs
   * (CodeRabbit PR #86 — native readers don't consume accessibilityState.invalid). */
  accessibilityLabel?: string;
}

export function OmpInput({ placeholder, value, onChangeText, secure, onClear, accessibilityLabel }: InputProps) {
  return (
    <View style={styles.inputRow}>
      <TextInput
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder}
        placeholderTextColor={colors.muted}
        secureTextEntry={secure}
        style={styles.input}
        autoCapitalize="none"
        autoCorrect={false}
        accessibilityLabel={accessibilityLabel}
      />
      {onClear !== undefined && value.length > 0 ? (
        <Pressable onPress={onClear} hitSlop={8} style={styles.clear}>
          <Text style={styles.clearText}>×</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  button: {
    height: 44,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
  },
  buttonGhost: {
    backgroundColor: colors.bg,
  },
  buttonText: {
    color: colors.onAccent,
    fontSize: fontSize.xl,
    fontWeight: fontWeight.semibold,
  },
  buttonTextGhost: {
    color: colors.muted,
  },
  inputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    height: 44,
    backgroundColor: colors.bg,
    borderWidth: 1.5,
    borderColor: colors.accent,
    borderRadius: radius.md,
    paddingHorizontal: 12,
  },
  input: {
    flex: 1,
    height: '100%',
    color: colors.text,
    fontSize: fontSize.lg,
    paddingVertical: 0,
  },
  clear: {
    paddingLeft: 8,
  },
  clearText: {
    color: colors.muted,
    fontSize: fontSize.xxl,
    fontWeight: fontWeight.medium,
  },
});