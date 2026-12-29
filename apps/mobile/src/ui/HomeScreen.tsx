/**
 * Home screen — Penpot board «Home / Mobile» (1200,0): header (logo +
 * search), tabs, two catalog sections (demo posters until the TMDB catalog
 * backend lands), bottom bar y736 h64 radius 16 surface with 5 tabs (owner
 * decision 2026-12-11: icons + labels; «Моё» active in accent).
 * Task 16 (spec §6): the TorrServer screen stays reachable from Home via the
 * «Настройки» tab entry (builder picks the entry point; `onOpenTorrServer`
 * is injected by the App composition root).
 * Plan 2026-12-29 (Task 5, spec §4): «Моё» tab renders the real local
 * favorites list (display-only cards, empty state «Пока пусто»); the other
 * demo stubs stay untouched.
 */
import { useEffect, useState } from 'react';
import { Image, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { colors, fontSize, fontWeight, radius } from './tokens';
import { Logo } from './Logo';
import { CatalogScreen } from './CatalogScreen';
import type { DetailDeps } from './CatalogDetailScreen';
import { getFavorites, subscribeFavorites, type FavoriteRecord } from '../services/favorites';

interface Props {
  /** Task 16 (spec §6): opens the TorrServer screen from the settings tab. */
  onOpenTorrServer: () => void;
  /** Plan 2026-12-28: watch-flow dependencies for the catalog detail window. */
  detailDeps: DetailDeps;
}

interface Poster {
  title: string;
  year: string;
  rating: string;
}

const POPULAR: Poster[] = [
  { title: 'Дюна', year: '2021', rating: '8.0' },
  { title: 'Арандати', year: '2024', rating: '8.7' },
  { title: 'Неон', year: '2022', rating: '7.9' },
];

const NEW_RELEASES: Poster[] = [
  { title: 'Карнавал', year: '2025', rating: '8.1' },
  { title: 'Матрица', year: '1999', rating: '7.6' },
  { title: 'Прибытие', year: '2016', rating: '7.8' },
];

const TABS = ['Новинки', 'Каталог', 'Моё', 'Пульт', 'Настройки'];
// Owner 2026-12-25: «Моё» and «Новинки» swapped in the bottom bar; «Моё»
// stays the active tab (accent + logo icon).
const ACTIVE_TAB = 'Моё';

/**
 * Line icons for the bottom bar (Penpot board ships placeholder ellipses;
 * owner asked for real icons 2026-12-25). Style matches the board: 2px
 * strokes in muted #9aa1ab, ~16px box, pure RN views.
 */
function TabIcon({ tab, active }: { tab: string; active?: boolean }) {
  const tint = active ? colors.accent : colors.muted;
  const line = { borderWidth: 2, borderColor: tint };
  if (tab === 'Новинки') {
    // sparkle: diamond outline + centre dot
    return (
      <View style={styles.iconBox}>
        <View style={[styles.sparkle, line]} />
        <View style={[styles.sparkleDot, { backgroundColor: tint }]} />
      </View>
    );
  }
  if (tab === 'Каталог') {
    // 2x2 grid
    return (
      <View style={styles.iconBox}>
        <View style={styles.grid}>
          {[0, 1, 2, 3].map((i) => (
            <View key={i} style={[styles.gridCell, line]} />
          ))}
        </View>
      </View>
    );
  }
  if (tab === 'Пульт') {
    // remote: rounded body + two buttons
    return (
      <View style={styles.iconBox}>
        <View style={[styles.remote, line]}>
          <View style={[styles.remoteDot, { backgroundColor: tint }]} />
          <View style={[styles.remoteDot, { marginTop: 3, backgroundColor: tint }]} />
        </View>
      </View>
    );
  }
  // Настройки: sliders
  return (
    <View style={styles.iconBox}>
      {[0, 1, 2].map((i) => (
        <View key={i} style={styles.sliderRow}>
          <View style={[styles.sliderTrack, { backgroundColor: tint }]} />
          <View style={[styles.sliderKnob, { left: 2 + i * 4, backgroundColor: tint }]} />
        </View>
      ))}
    </View>
  );
}

export function HomeScreen({ onOpenTorrServer, detailDeps }: Props) {
  const [activeTab, setActiveTab] = useState(ACTIVE_TAB);
  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <View style={styles.headerLeft}>
          <Logo size={28} />
          {/* Owner 2026-12-25: «Каталог» title sits right of the header logo. */}
          {activeTab === 'Каталог' ? (
            <Text style={styles.headerTitle}>Каталог</Text>
          ) : null}
        </View>
        <View style={styles.searchIcon}>
          {/* Account icon (owner 2026-12-25): head circle + shoulders arc,
              2px muted strokes like the other nav icons. */}
          <View style={styles.accountHead} />
          <View style={styles.accountBody} />
        </View>
      </View>

      {activeTab === 'Каталог' ? (
        <CatalogScreen detailDeps={detailDeps} />
      ) : activeTab === 'Настройки' ? (
        // Task 16 (spec §6): «Экран всегда доступен из HomeScreen» - the
        // TorrServer entry lives in the settings tab (builder's pick).
        <View style={styles.settings}>
          <Text style={styles.sectionTitle}>Настройки</Text>
          <Pressable style={styles.settingsRow} onPress={onOpenTorrServer}>
            <Text style={styles.settingsRowText}>TorrServer</Text>
          </Pressable>
        </View>
      ) : activeTab === 'Моё' ? (
        // Plan 2026-12-29 (spec §4): the demo «Моё» stub is replaced by the
        // real local favorites list (other demo stubs untouched).
        <FavoritesTab />
      ) : (
        <>
          <View style={styles.tabs}>
            <View style={styles.tabActiveWrap}>
              <Text style={styles.tabActive}>Фильмы</Text>
              <View style={styles.underline} />
            </View>
            <Text style={styles.tab}>Сериалы</Text>
            <Text style={styles.tab}>Люди</Text>
          </View>

          <ScrollView style={styles.scroll} showsVerticalScrollIndicator={false}>
            <Section title="Популярное" items={POPULAR} />
            <Section title="Новинки" items={NEW_RELEASES} />
            <View style={styles.scrollBottomSpacer} />
          </ScrollView>
        </>
      )}

      <View style={styles.bottomBar}>
        {TABS.map((label) => {
          const active = label === activeTab;
          return (
            <Pressable
              key={label}
              style={styles.bottomItem}
              onPress={() => setActiveTab(label)}
              // Mobile UI audit FIX-7: tab selection exposed to screen
              // readers (e3c0652 pattern: role button + selected state).
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
            >
              {/* Owner 2026-12-25 (rev): active tab changes ICON COLOR only,
                  never swaps the icon; «Моё» keeps the logo as its own icon. */}
              {label === 'Моё' ? (
                <View style={styles.iconSlot}>
                  <Logo size={31.5} />
                </View>
              ) : (
                <View style={styles.iconSlot}>
                  <TabIcon tab={label} active={active} />
                </View>
              )}
              <Text style={active ? styles.bottomLabelActive : styles.bottomLabel}>
                {label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

function Section({ title, items }: { title: string; items: Poster[] }) {
  return (
    <View style={styles.section}>
      <Text style={styles.sectionTitle}>{title}</Text>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.rowScroll}
        contentContainerStyle={styles.rowContent}
      >
        {items.map((item) => (
          <View key={item.title} style={styles.card}>
            <View style={styles.poster}>
              <View style={styles.badge}>
                <Text style={styles.badgeText}>{item.rating}</Text>
              </View>
            </View>
            <Text style={styles.cardTitle} numberOfLines={1}>
              {item.title}
            </Text>
            <Text style={styles.cardYear}>{item.year}</Text>
          </View>
        ))}
      </ScrollView>
    </View>
  );
}

/**
 * Plan 2026-12-29 (spec §4): «Моё» tab — the real list from the local
 * favorites store (Task 1 records carry display fields next to the key, so
 * the tab paints offline without a TMDB key and no batch-fetch on render).
 * Cards are DISPLAY-ONLY (owner ruling: not Pressable — no dead taps);
 * empty state «Пока пусто».
 */
function FavoritesTab() {
  const [favorites, setFavorites] = useState<FavoriteRecord[]>(() => getFavorites());

  // Re-render on every toggle (the detail-screen heart writes the store).
  useEffect(() => subscribeFavorites(() => setFavorites(getFavorites())), []);

  if (favorites.length === 0) {
    return (
      <View style={styles.favoritesEmpty}>
        <Text style={styles.favoritesEmptyText}>Пока пусто</Text>
      </View>
    );
  }

  return (
    <ScrollView style={styles.scroll} showsVerticalScrollIndicator={false}>
      <View style={styles.favoritesSection}>
        <Text style={styles.sectionTitle}>Моё</Text>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={styles.rowScroll}
          contentContainerStyle={styles.rowContent}
        >
          {favorites.map((fav) => (
            <View key={fav.key} style={styles.card}>
              {fav.poster !== null ? (
                <Image source={{ uri: fav.poster }} style={styles.posterImage} resizeMode="cover" />
              ) : (
                <View style={styles.poster} />
              )}
              <Text style={styles.cardTitle} numberOfLines={1}>
                {fav.title}
              </Text>
              <Text style={styles.cardYear}>{fav.year}</Text>
            </View>
          ))}
        </ScrollView>
      </View>
      <View style={styles.scrollBottomSpacer} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  header: {
    height: 44,
    marginTop: 12,
    marginHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  headerTitle: {
    color: colors.text,
    fontSize: fontSize.xl,
    fontWeight: fontWeight.bold,
  },
  searchIcon: {
    width: 24,
    height: 24,
    alignItems: 'center',
    justifyContent: 'flex-end',
    paddingBottom: 2,
  },
  accountHead: {
    width: 7,
    height: 7,
    borderRadius: 4,
    borderWidth: 2,
    borderColor: colors.muted,
  },
  accountBody: {
    width: 15,
    height: 7,
    borderTopLeftRadius: 8,
    borderTopRightRadius: 8,
    borderWidth: 2,
    borderBottomWidth: 0,
    borderColor: colors.muted,
    marginTop: 2,
  },
  tabs: {
    height: 36,
    marginTop: 10,
    marginHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 44,
  },
  // Task 16 settings tab: surface rows like the catalog cards.
  settings: {
    flex: 1,
    marginTop: 10,
    paddingHorizontal: 16,
    gap: 10,
  },
  settingsRow: {
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    padding: 14,
  },
  settingsRowText: {
    color: colors.text,
    fontSize: fontSize.lg,
    fontWeight: fontWeight.medium,
  },
  tabActiveWrap: {
    alignItems: 'flex-start',
  },
  tabActive: {
    color: colors.accent,
    fontSize: fontSize.xl,
    fontWeight: fontWeight.semibold,
  },
  underline: {
    width: 60,
    height: 3,
    borderRadius: 2,
    backgroundColor: colors.accent,
    marginTop: 7,
  },
  tab: {
    color: colors.muted,
    fontSize: fontSize.xl,
    fontWeight: fontWeight.medium,
  },
  scroll: {
    flex: 1,
    marginTop: 10,
  },
  scrollBottomSpacer: {
    // CodeRabbit PR #79: the bottom bar overlays 64px; reserve the same
    // 76px inset the catalog list uses so the last card clears the bar.
    height: 76,
  },
  section: {
    marginBottom: 10,
  },
  sectionTitle: {
    color: colors.text,
    fontSize: fontSize.xl,
    fontWeight: fontWeight.bold,
    marginHorizontal: 16,
    marginBottom: 10,
  },
  rowScroll: {
    flexGrow: 0,
  },
  rowContent: {
    paddingHorizontal: 16,
    gap: 12,
  },
  card: {
    width: 104,
  },
  poster: {
    width: 104,
    height: 140,
    backgroundColor: colors.surface,
    borderRadius: radius.md,
  },
  badge: {
    position: 'absolute',
    top: 6,
    right: 6,
    width: 30,
    height: 16,
    borderRadius: radius.pill,
    backgroundColor: colors.bg,
    borderWidth: 1,
    borderColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  badgeText: {
    color: colors.accent,
    fontSize: fontSize.sm,
    fontWeight: fontWeight.semibold,
  },
  cardTitle: {
    color: colors.text,
    fontSize: fontSize.md,
    fontWeight: fontWeight.semibold,
    marginTop: 6,
  },
  cardYear: {
    color: colors.muted,
    fontSize: fontSize.sm,
    fontWeight: fontWeight.regular,
    marginTop: 1,
  },
  // Plan 2026-12-29 (Task 5): «Моё» tab — empty state + real-poster card.
  favoritesEmpty: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
  },
  favoritesEmptyText: {
    color: colors.muted,
    fontSize: fontSize.lg,
  },
  favoritesSection: {
    marginBottom: 10,
  },
  posterImage: {
    width: 104,
    height: 140,
    borderRadius: radius.md,
  },
  bottomBar: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    height: 64,
    // Task 5 (catalog redesign): frosted-look bar — solid surface token (no
    // semi-transparency token exists) + 1px white hairline on top. The
    // rgba literal is the single sanctioned exception to tokens-only.
    backgroundColor: colors.surface,
    borderTopWidth: 1,
    borderTopColor: 'rgba(255, 255, 255, 0.06)',
    // Owner 2026-12-25: no rounded top corners.
    // Owner 2026-12-25 (fix): tabs were packed left (gap only); spread them
    // evenly across the bar so the set is visually centered.
    flexDirection: 'row',
    paddingHorizontal: 8,
    paddingTop: 10,
    justifyContent: 'space-evenly',
  },
  bottomItem: {
    width: 56,
    alignItems: 'center',
    gap: 3,
    // Owner 2026-12-25: fixed icon slot keeps all labels on one baseline
    // even with the +50% «Моё» logo (overflow centered, bar not clipped).
    height: 44,
    justifyContent: 'flex-start',
  },
  iconSlot: {
    height: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconBox: {
    width: 16,
    height: 16,
    marginTop: 1,
    alignItems: 'center',
    justifyContent: 'center',
    // Owner 2026-12-25: bottom-bar icons +15%.
    transform: [{ scale: 1.15 }],
  },
  sparkle: {
    width: 10,
    height: 10,
    borderRadius: 2,
    transform: [{ rotate: '45deg' }],
  },
  sparkleDot: {
    position: 'absolute',
    left: 6.5,
    top: 6.5,
    width: 3,
    height: 3,
    borderRadius: 2,
    backgroundColor: colors.muted,
  },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    width: 15,
    gap: 3,
  },
  gridCell: {
    width: 6,
    height: 6,
    borderRadius: 1.5,
  },
  remote: {
    width: 10,
    height: 16,
    borderRadius: 3,
    alignItems: 'center',
    justifyContent: 'center',
  },
  remoteDot: {
    width: 3,
    height: 3,
    borderRadius: 2,
    backgroundColor: colors.muted,
  },
  sliderRow: {
    position: 'relative',
    width: 16,
    height: 5,
    justifyContent: 'center',
  },
  sliderTrack: {
    position: 'absolute',
    left: 0,
    right: 0,
    height: 2,
    borderRadius: 1,
    backgroundColor: colors.muted,
  },
  sliderKnob: {
    position: 'absolute',
    top: 0.5,
    width: 4,
    height: 4,
    borderRadius: 2,
    backgroundColor: colors.muted,
  },
  bottomLabel: {
    color: colors.muted,
    // Mobile UI audit FIX-14: named token (fontSize.xs * 1.15 inline before).
    fontSize: fontSize.tabLabel,
    fontWeight: fontWeight.regular,
  },
  bottomLabelActive: {
    color: colors.accent,
    fontSize: fontSize.tabLabel,
    fontWeight: fontWeight.semibold,
  },
});