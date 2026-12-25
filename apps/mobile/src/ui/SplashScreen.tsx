/**
 * Splash screen — Penpot board «Splash / Mobile» (0,0 360x800): bg #101115,
 * logo only (no wordmark), size max(128, 35.56vmin) per owner decision.
 */
import { Dimensions, StyleSheet, View } from 'react-native';
import { colors } from './tokens';
import { Logo } from './Logo';

const { width, height } = Dimensions.get('window');
const logoSize = Math.max(128, Math.round(Math.min(width, height) * 0.3556));

export function SplashScreen() {
  return (
    <View style={styles.container}>
      <Logo size={logoSize} />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.bg,
    alignItems: 'center',
    justifyContent: 'center',
  },
});