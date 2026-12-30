/**
 * Mode segment control for the catalog redesign (plan 2026-12-28-catalog-
 * redesign, Task 2) - iOS-style pill segments (В тренде / Фильмы / Сериалы /
 * Люди / Поиск) in a horizontally scrollable row (scrolls on overflow, per
 * the spec's segment decision). Active segment: accent bg + onAccent text;
 * inactive: surface bg + muted text - the established CatalogScreen
 * filter-chip pattern. Pure presentational: the parent owns mode state and
 * all side effects (feed loading, etc.).
 */
import { Pressable, ScrollView, StyleSheet, Text } from 'react-native';
import { colors, fontSize, fontWeight, radius } from './tokens';

export interface ModeSegment {
  id: string;
  label: string;
}

interface ModeSegmentsProps {
  modes: ModeSegment[];
  /** Currently selected segment id. */
  active: string;
  onPress: (id: string) => void;
}

export function ModeSegments({ modes, active, onPress }: ModeSegmentsProps) {
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={styles.scroll}
      contentContainerStyle={styles.content}
    >
      {modes.map((mode) => {
        const isActive = mode.id === active;
        return (
          <Pressable
            key={mode.id}
            style={[styles.segment, isActive ? styles.segmentActive : null]}
            onPress={() => onPress(mode.id)}
            // Mobile UI audit FIX-7: segment selection exposed to screen
            // readers (e3c0652 pattern: role button + selected state).
            accessibilityRole="button"
            accessibilityState={{ selected: isActive }}
          >
            <Text style={[styles.label, isActive ? styles.labelActive : null]}>
              {mode.label}
            </Text>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  // Row height equals filterChip (26 dp). flexShrink 0 is required: RN's
  // ScrollView base style sets flexShrink 1 and shrank the row in the
  // catalog column, clipping the pills.
  scroll: {
    flexGrow: 0,
    flexShrink: 0,
    height: 26,
  },
  content: {
    paddingHorizontal: 16,
    gap: 8,
  },
  // Height matches filterChip; label is centred with no Android font padding.
  segment: {
    height: 26,
    paddingHorizontal: 8,
    borderRadius: radius.sm,
    backgroundColor: colors.surface,
    alignItems: 'center',
    justifyContent: 'center',
  },
  segmentActive: {
    backgroundColor: colors.accent,
  },
  label: {
    color: colors.muted,
    fontSize: fontSize.sm,
    lineHeight: 14,
    includeFontPadding: false,
    textAlignVertical: 'center',
    fontWeight: fontWeight.medium,
  },
  labelActive: {
    color: colors.onAccent,
  },
});