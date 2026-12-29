/**
 * Trailer bottom sheet for the catalog detail screen (plan
 * 2026-12-29-mobile-catalog-extension, Task 3) — the owner chose an EMBEDDED
 * player (not an external YouTube handoff): the trailer renders inside a
 * react-native-webview YouTube iframe-embed (`https://www.youtube.com/embed/<key>?autoplay=1`).
 *
 * Geometry mirrors WatchSheet (spec builder ruling: reuse the sheet pattern,
 * no cap-pattern needed): dimmed full-screen overlay (tokens colors.overlay),
 * absolute-fill scrim Pressable that closes on outside tap, and the panel in a
 * box-none panelZone bottom-aligned 260 px above the screen bottom (the
 * device-smoke verified clearance over the HomeScreen bottom bar). The panel
 * is content-sized: header «Трейлер» + «×», the 16:9 player, and the
 * «Открыть в YouTube» fallback button (the parent wires Linking via
 * onOpenExternal — the embed can fail on locked-down devices).
 *
 * WebView hardening per spec: javaScriptEnabled (the embed requires it),
 * originWhitelist pinned to https://www.youtube.com, and the
 * no-cookie/no-storage requirement ENFORCED explicitly (CodeRabbit PR #94
 * F-F — omitting the props does NOT disable persistence: Android defaults
 * third-party cookies and DOM storage ON, iOS defaults to the persistent
 * website data store): thirdPartyCookiesEnabled=false + domStorageEnabled=
 * false (Android) and incognito (iOS). Russian labels are hardcoded
 * (CatalogScreen pattern; i18n not in scope).
 */
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { WebView } from 'react-native-webview';
import { colors, fontSize, fontWeight, radius } from './tokens';
import { OmpButton } from './components';

interface TrailerSheetProps {
  /** YouTube video key (TMDB trailer id); the embed uri is built from it. */
  youtubeKey: string;
  /** Closes the sheet (scrim tap / «×»; back gesture is the parent's job). */
  onClose: () => void;
  /** «Открыть в YouTube» fallback — the parent opens the watch URL via Linking. */
  onOpenExternal: () => void;
}

export function TrailerSheet({ youtubeKey, onClose, onOpenExternal }: TrailerSheetProps) {
  return (
    <View style={styles.overlay}>
      {/* Outside tap closes the sheet; the panel lives inside the box-none
          panelZone, so taps there still reach the scrim underneath (same
          pattern as WatchSheet). */}
      <Pressable
        style={styles.scrim}
        onPress={onClose}
        accessibilityRole="button"
        accessibilityLabel="Закрыть"
      />
      <View style={styles.panelZone}>
        <View style={styles.panel}>
          <View style={styles.panelHeader}>
            <Text style={styles.panelTitle} numberOfLines={1}>
              Трейлер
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
          {/* Embedded player: https-only embed, JS on (embed requirement);
              cookies/site-data persistence explicitly OFF (CodeRabbit PR #94
              F-F): Android third-party cookies + DOM storage default ON, iOS
              defaults to the persistent store without `incognito`. */}
          <WebView
            source={{ uri: `https://www.youtube.com/embed/${youtubeKey}?autoplay=1` }}
            originWhitelist={['https://www.youtube.com']}
            javaScriptEnabled
            thirdPartyCookiesEnabled={false}
            domStorageEnabled={false}
            incognito
            style={styles.player}
          />
          <View style={styles.actions}>
            <OmpButton
              label="Открыть в YouTube"
              padHorizontal={16}
              radiusOverride={radius.pill}
              onPress={onOpenExternal}
            />
          </View>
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
  // Absolute-fill scrim behind the panel (WatchSheet pattern) — outside taps
  // anywhere close the sheet.
  scrim: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
  },
  // Full-width zone from the overlay top down to the 260 px bottom offset
  // (WatchSheet geometry: device-smoke clearance over the 64 px bottom bar +
  // gesture area). pointerEvents 'box-none' keeps outside taps on the scrim;
  // justifyContent 'flex-end' bottom-aligns the content-sized panel.
  panelZone: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 260,
    pointerEvents: 'box-none',
    justifyContent: 'flex-end',
  },
  // Content-sized (header + 16:9 player + fallback button — no ScrollView, so
  // WatchSheet's explicit-height budget does not apply); maxHeight keeps the
  // panel inside the zone on short screens.
  panel: {
    backgroundColor: colors.surface,
    borderTopLeftRadius: radius.lg,
    borderTopRightRadius: radius.lg,
    paddingTop: 8,
    maxHeight: '100%',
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
  // 16:9 player (spec: WebView aspect 16:9); full-bleed inside the panel.
  player: {
    width: '100%',
    aspectRatio: 16 / 9,
    backgroundColor: colors.bg,
  },
  actions: {
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 16,
  },
});