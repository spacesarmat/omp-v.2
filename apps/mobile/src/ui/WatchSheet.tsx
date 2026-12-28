/**
 * Watch-results bottom sheet for the catalog detail screen (plan
 * 2026-12-28-catalog-redesign, Task 4) — the parser-search results moved out
 * of the inline detail list into an Apple-TV-style sheet: dimmed full-screen
 * overlay (tokens colors.overlay — the detailChip overlay pattern), a surface
 * panel with grab-handle, one row per release (title numberOfLines 1, the
 * «size · seeds · parser» line, «Скачать» accent pill) and the «Показать ещё»
 * cap control (RESULT_RENDER_CAP steps via detailWatch.visibleResults).
 *
 * Closes on outside tap (scrim) or the «×» button; the parent's hardware-back
 * handler closes the sheet first while it is open. Device-smoke fix (Task 6,
 * S21 2026-12-28): the panel gets an EXPLICIT height budget (a collapsed
 * auto-height panel + flex:1 ScrollView rendered zero rows) and sits 260 px
 * ABOVE the screen bottom (absolute bottom offset) — outside the HomeScreen
 * bottom-bar overlap zone, so rows and «×» are visible and tappable (the old
 * internal paddingBottom 260 guard is removed as redundant).
 *
 * Russian labels are hardcoded (CatalogScreen pattern; i18n not in scope).
 */
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { colors, fontSize, fontWeight, radius } from './tokens';
import { OmpButton } from './components';
import type { TorrentResult } from '../services/parsersSearch';
import { visibleResults } from '../services/detailWatch';

interface WatchSheetProps {
  /** Combined parser results (already sorted by the parent). */
  results: TorrentResult[];
  /** Rendered-row cap (RESULT_RENDER_CAP steps); «Показать ещё» raises it. */
  visibleCount: number;
  /** Raises the cap by RESULT_RENDER_CAP (parent state). */
  onMore: () => void;
  /** Closes the sheet (scrim tap / «×»; back gesture is the parent's job). */
  onClose: () => void;
  /** «Скачать» — magnet handoff (the parent's onHandoff). */
  onPick: (result: TorrentResult) => void;
  /** Handoff in flight: rows and «Показать ещё» are disabled and the
   * «Добавляю…» hint renders inside the sheet (the body hint is covered by
   * the overlay). Mirrors the old inline list's handingoff-disabled rule. */
  busy?: boolean;
  /** Greptile PR #93 P2 (F3): the handoff outcome message, rendered inside
   * the sheet next to the busy hint — at body level it would be covered by
   * the overlay panel. null/'' renders nothing. */
  message?: string | null;
}

export function WatchSheet({
  results,
  visibleCount,
  onMore,
  onClose,
  onPick,
  busy = false,
  message = null,
}: WatchSheetProps) {
  return (
    <View style={styles.overlay}>
      {/* Outside tap closes the sheet; the panel is a sibling, so taps there
          never reach the scrim. */}
      <Pressable style={styles.scrim} onPress={onClose} />
      <View style={styles.panel}>
        <View style={styles.grab} />
        <View style={styles.panelHeader}>
          <Text style={styles.panelTitle} numberOfLines={1}>
            Раздачи
          </Text>
          <Pressable
            onPress={onClose}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="Закрыть"
          >
            <Text style={styles.close}>×</Text>
          </Pressable>
        </View>
        <ScrollView style={styles.list} contentContainerStyle={styles.listContent}>
          {/* Greptile PR #92 P2 cap behaviour preserved: only the first
              visibleCount rows are mounted; «показать ещё» raises the cap. */}
          {visibleResults(results, visibleCount).map((result) => {
            const disabled = result.magnet === null || busy;
            return (
              <View key={result.id} style={[styles.row, disabled ? styles.rowDisabled : null]}>
                <View style={styles.rowText}>
                  <Text style={styles.rowTitle} numberOfLines={1}>
                    {result.title}
                  </Text>
                  <Text style={styles.rowMeta} numberOfLines={1}>
                    {[
                      result.sizeLabel,
                      result.seeds !== null ? 'сиды: ' + String(result.seeds) : null,
                      result.parserName,
                    ]
                      .filter((part) => part !== null)
                      .join(' · ')}
                  </Text>
                </View>
                <Pressable
                  onPress={() => onPick(result)}
                  disabled={disabled}
                  style={({ pressed }) => [styles.pick, pressed ? { opacity: 0.85 } : null]}
                >
                  <Text style={styles.pickText}>Скачать</Text>
                </Pressable>
              </View>
            );
          })}
          {busy ? <Text style={styles.busy}>Добавляю…</Text> : null}
          {/* Greptile PR #93 P2 (F3): the outcome renders INSIDE the sheet —
              the body-level message is covered by the panel while open. Same
              ok/error rule as CatalogDetailScreen's body message. */}
          {message !== null && message !== '' ? (
            <Text
              style={
                message === 'Добавлено в TorrServer' ? styles.messageOk : styles.message
              }
            >
              {message}
            </Text>
          ) : null}
          {!busy && results.length > visibleCount ? (
            <OmpButton
              label={`Показать ещё (${String(results.length - visibleCount)})`}
              padHorizontal={16}
              radiusOverride={radius.pill}
              onPress={onMore}
            />
          ) : null}
        </ScrollView>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  overlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: colors.overlay,
  },
  // CodeRabbit PR #93 round 3 (R3): the scrim fills the WHOLE overlay behind
  // the panel (absolute fill) — the old flex:1 scrim covered only the space
  // ABOVE the panel, leaving the dimmed zone below it outside the scrim
  // Pressable (outside taps there did not close the sheet).
  scrim: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
  },
  panel: {
    // CodeRabbit PR #93 round 3 (R3): bottom-anchored sibling rendered AFTER
    // the scrim, so it stays on top and panel taps never reach the scrim;
    // bottom:260 replaces the old marginBottom:260 offset. The 260 px keeps
    // the panel ABOVE the HomeScreen bottom bar (~192 px incl. gesture area
    // on S21), so rows/«Скачать»/«×» never land in the tab-bar tap zone.
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 260,
    backgroundColor: colors.surface,
    borderTopLeftRadius: radius.lg,
    borderTopRightRadius: radius.lg,
    paddingTop: 8,
    // Explicit height budget (device-smoke fix): an auto-height panel with a
    // flex:1 ScrollView collapsed to ~186 px and rendered no rows. 55% leaves
    // room for the 260 px bottom offset on every phone-sized screen.
    height: '55%',
  },
  grab: {
    alignSelf: 'center',
    width: 40,
    height: 4,
    borderRadius: radius.pill,
    backgroundColor: colors.muted,
    marginBottom: 8,
  },
  panelHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingBottom: 8,
  },
  panelTitle: { color: colors.text, fontSize: fontSize.xl, fontWeight: fontWeight.semibold },
  close: { color: colors.muted, fontSize: fontSize.xxl, paddingHorizontal: 4 },
  list: { flex: 1, flexShrink: 1 },
  // The panel itself sits above the bottom-bar zone (bottom offset 260), so
  // no internal overlap padding is needed anymore.
  listContent: { paddingHorizontal: 16, paddingVertical: 8, gap: 8 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: colors.bg,
    borderRadius: radius.md,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  rowDisabled: { opacity: 0.5 },
  rowText: { flex: 1, gap: 2 },
  rowTitle: { color: colors.text, fontSize: fontSize.base },
  rowMeta: { color: colors.muted, fontSize: fontSize.sm },
  pick: {
    backgroundColor: colors.accent,
    borderRadius: radius.pill,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  pickText: { color: colors.onAccent, fontSize: fontSize.sm, fontWeight: fontWeight.semibold },
  busy: { color: colors.muted, fontSize: fontSize.lg },
  // Greptile PR #93 P2 (F3): in-sheet outcome message — same palette rule as
  // the detail body (ok for the success string, muted for everything else).
  message: { color: colors.muted, fontSize: fontSize.lg },
  messageOk: { color: colors.ok, fontSize: fontSize.lg, fontWeight: fontWeight.medium },
});