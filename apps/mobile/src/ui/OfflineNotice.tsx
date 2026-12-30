// «Нет сети» notice (owner 2026-12-30): shown while the current screen's TMDB
// data came from an expired cache after a network failure. The stale flag
// lives in each screen's own phase state (no shared store). Inline variant
// sits under the catalog header; floating variant overlays overlay screens.
import { StyleSheet, Text, View } from 'react-native';
import { colors, fontSize, radius } from './tokens';

export function OfflineNotice({
  visible,
  floating = false,
  compact = false,
}: {
  visible: boolean;
  floating?: boolean;
  /** No outer margins: for containers that already pad their content. */
  compact?: boolean;
}) {
  if (!visible) return null;
  return (
    <View
      style={floating ? styles.floating : compact ? styles.compact : styles.inline}
      pointerEvents="none"
    >
      <View style={styles.pill}>
        <Text style={styles.text}>Нет сети - показаны сохранённые данные</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  inline: {
    marginHorizontal: 16,
    marginTop: 8,
    alignItems: 'flex-start',
  },
  compact: {
    alignItems: 'flex-start',
  },
  floating: {
    position: 'absolute',
    left: 16,
    right: 16,
    bottom: 18,
    alignItems: 'center',
    zIndex: 10,
  },
  pill: {
    backgroundColor: colors.surfaceTranslucent,
    borderRadius: radius.sm,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  text: { color: colors.text, fontSize: fontSize.sm },
});
