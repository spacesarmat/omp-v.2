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
import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { colors, fontSize, fontWeight, radius } from './tokens';
import { OmpButton } from './components';
import {
  filterResultsByQuality,
  filterResultsBySeason,
  type QualityKey,
  type TorrentResult,
} from '../services/parsersSearch';
import { HANDOFF_ADDED_MESSAGE, visibleResults } from '../services/detailWatch';

const QUALITY_OPTIONS: QualityKey[] = ['2160p', '1080p', '720p', '480p'];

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
  /** TV season numbers for the season filter chips (empty = no season row). */
  seasons?: number[];
}

export function WatchSheet({
  results,
  visibleCount,
  onMore,
  onClose,
  onPick,
  busy = false,
  message = null,
  seasons = [],
}: WatchSheetProps) {
  // Owner design pass 2026-12-29: season + quality are client-side title
  // filters over the already-fetched parser results (no search contract change).
  const [season, setSeason] = useState<number | null>(null);
  const [quality, setQuality] = useState<QualityKey | null>(null);
  const filtered = filterResultsByQuality(filterResultsBySeason(results, season), quality);
  return (
    <View style={styles.overlay}>
      {/* Outside tap closes the sheet; the panel lives inside the box-none
          panelZone, so taps there still reach the scrim underneath.
          Mobile UI audit FIX-7: the scrim is a full-screen tap target — name
          it for screen readers (same pattern as the «×» button). */}
      <Pressable
        style={styles.scrim}
        onPress={onClose}
        accessibilityRole="button"
        accessibilityLabel="Закрыть"
      />
      <View style={styles.panelZone}>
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
          {seasons.length > 0 ? (
            <ScrollView
              horizontal
              style={styles.filterRow}
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.filterRowContent}
            >
              <Pressable
                style={[styles.filterChip, season === null ? styles.filterChipOn : null]}
                onPress={() => setSeason(null)}
                accessibilityRole="button"
                accessibilityState={{ selected: season === null }}
              >
                <Text style={[styles.filterText, season === null ? styles.filterTextOn : null]}>
                  Все сезоны
                </Text>
              </Pressable>
              {seasons.map((n) => (
                <Pressable
                  key={n}
                  style={[styles.filterChip, season === n ? styles.filterChipOn : null]}
                  onPress={() => setSeason(season === n ? null : n)}
                  accessibilityRole="button"
                  accessibilityState={{ selected: season === n }}
                >
                  <Text style={[styles.filterText, season === n ? styles.filterTextOn : null]}>
                    Сезон {n}
                  </Text>
                </Pressable>
              ))}
            </ScrollView>
          ) : null}
          <ScrollView
            horizontal
            style={styles.filterRow}
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.filterRowContent}
          >
            <Pressable
              style={[styles.filterChip, quality === null ? styles.filterChipOn : null]}
              onPress={() => setQuality(null)}
              accessibilityRole="button"
              accessibilityState={{ selected: quality === null }}
            >
              <Text style={[styles.filterText, quality === null ? styles.filterTextOn : null]}>
                Любое качество
              </Text>
            </Pressable>
            {QUALITY_OPTIONS.map((q) => (
              <Pressable
                key={q}
                style={[styles.filterChip, quality === q ? styles.filterChipOn : null]}
                onPress={() => setQuality(quality === q ? null : q)}
                accessibilityRole="button"
                accessibilityState={{ selected: quality === q }}
              >
                <Text style={[styles.filterText, quality === q ? styles.filterTextOn : null]}>
                  {q === '2160p' ? '4K' : q === '1080p' ? '1080p' : q === '720p' ? '720p' : '480p'}
                </Text>
              </Pressable>
            ))}
          </ScrollView>
          <ScrollView style={styles.list} contentContainerStyle={styles.listContent}>
            {filtered.length === 0 ? (
              <Text style={styles.emptyFilter}>Под фильтр ничего не подходит</Text>
            ) : null}
            {/* Greptile PR #92 P2 cap behaviour preserved: only the first
                visibleCount rows are mounted; «показать ещё» raises the cap. */}
            {visibleResults(filtered, visibleCount).map((result) => {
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
                  message === HANDOFF_ADDED_MESSAGE ? styles.messageOk : styles.message
                }
              >
                {message}
              </Text>
            ) : null}
            {!busy && filtered.length > visibleCount ? (
              <OmpButton
                label={`Показать ещё (${String(filtered.length - visibleCount)})`}
                padHorizontal={16}
                radiusOverride={radius.pill}
                onPress={onMore}
              />
            ) : null}
          </ScrollView>
        </View>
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
  // Greptile PR #93 round 3 (panel overflow): the zone spans the full width
  // from the overlay top down to the 260 px bottom offset — exactly the
  // space available to the panel. Mobile UI audit FIX-11: 260 is NOT the bar
  // height — the HomeScreen bar is 64 px; 260 is the device-smoke verified
  // clearance over the 64 px bar plus the Android gesture area (same
  // rationale as CatalogDetailScreen scrollContent). On screens shorter than
  // ~578 dp the old bottom:260 + height:'55%' (of the FULL screen) pushed the
  // panel top to 0.45H - 260 < 0, i.e. ABOVE the overlay — the heading and
  // «×» left the tappable area. Inside the zone the panel's 55% is measured
  // against the available space (H - 260), so its top is clamped to >= 0
  // everywhere.
  // pointerEvents 'box-none': the zone itself never intercepts touches, so
  // taps outside the panel still reach the scrim Pressable underneath
  // (outside-tap dismissal intact); the panel child keeps its own touches.
  // justifyContent 'flex-end' bottom-aligns the panel at screen bottom - 260.
  panelZone: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    // Owner design pass 2026-12-29: the Home bottom bar is hidden while a
    // detail overlay is open, so the sheet only clears the Android gesture
    // area (was 260 = 64 bar + gesture clearance with the bar visible).
    bottom: 96,
    pointerEvents: 'box-none',
    justifyContent: 'flex-end',
  },
  panel: {
    // Rendered inside panelZone (only child): position/left/right/bottom are
    // handled by the zone; the panel only fills it. height '55%' keeps the
    // device-smoke explicit budget (an auto-height panel with a flex:1
    // ScrollView collapsed to ~186 px and rendered no rows); maxHeight '100%'
    // guarantees it never exceeds the zone on short screens.
    backgroundColor: colors.surface,
    borderTopLeftRadius: radius.lg,
    borderTopRightRadius: radius.lg,
    paddingTop: 8,
    height: '55%',
    maxHeight: '100%',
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
  filterRow: { flexGrow: 0, flexShrink: 0 },
  filterRowContent: { paddingHorizontal: 16, paddingVertical: 6, gap: 8 },
  filterChip: {
    backgroundColor: colors.bg,
    borderRadius: radius.pill,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  filterChipOn: { backgroundColor: colors.accent },
  filterText: { color: colors.muted, fontSize: fontSize.sm },
  filterTextOn: { color: colors.onAccent, fontWeight: fontWeight.semibold },
  emptyFilter: { color: colors.muted, fontSize: fontSize.lg },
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