/**
 * Home screen - Penpot board «Home / Mobile» (1200,0): header (logo +
 * search), tabs, two catalog sections (demo posters until the TMDB catalog
 * backend lands), bottom bar y736 h64 radius 16 surface with 5 tabs (owner
 * decision 2026-12-11: icons + labels; «Моё» active in accent).
 * Task 16 (spec §6): the TorrServer screen stays reachable from Home via the
 * «Настройки» tab entry (builder picks the entry point; `onOpenTorrServer`
 * is injected by the App composition root).
 * Plan 2026-12-29 (Task 5, spec §4): «Моё» tab renders the real local
 * favorites list (display-only cards, empty state «Пока пусто»); the other
 * demo stubs stay untouched. Owner 2026-12-30: «Моё» also shows the local
 * watch history in the «Продолжить» block (newest first). Tapping a card in
 * «Продолжить»/«Избранное» opens the material detail overlay (own stack over
 * «Моё», same detail/person/collection screens and swipe/Back behavior).
 */
import { useEffect, useRef, useState } from 'react';
import {
  BackHandler,
  Image,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { colors, fontSize, fontWeight, radius } from './tokens';
import { Logo } from './Logo';
import { OmpButton } from './components';
import { CatalogScreen } from './CatalogScreen';
import type { DetailDeps } from './CatalogDetailScreen';
import { CatalogOverlayStack } from './CatalogOverlayStack';
import {
  EMPTY_BACK_STACK,
  nextBackStack,
  removeBackStackEntry,
  type BackStackEntry,
  type BackStackState,
} from './catalog-stack';
import type { Chip, MediaKind } from '../../../client/src/tmdb/catalog';
import type { TmdbClient } from '../../../client/src/tmdb/client';
import { chipRefFromKey } from '../data/tmdb-details';
import { createMobileTmdbClient } from '../data/tmdb-client';
import { resolveTmdbKey } from '../data/tmdb-key';
import {
  getFavorites,
  removeFavorite,
  subscribeFavorites,
  type FavoriteRecord,
} from '../services/favorites';
import { clearHistory, getHistory, removeHistory, subscribeHistory } from '../services/history';
import {
  DEFAULT_CATALOG_SETTINGS,
  PAGE_SIZE_OPTIONS,
  ROW_COUNT_OPTIONS,
  type CatalogSettings,
} from '../data/catalog-settings';
import { loadCatalogSettings, saveCatalogSettings } from '../data/catalog-settings-store';

interface Props {
  /** Task 16 (spec §6): opens the TorrServer screen from the settings tab. */
  onOpenTorrServer: () => void;
  /** Plan 2026-12-28: watch-flow dependencies for the catalog detail window. */
  detailDeps: DetailDeps;
  /** Dev-only: long-press on the header logo toggles the smoke controls. */
  onToggleDevTools?: () => void;
  /** Owner 2026-12-29: tab to open on mount (Back from TorrServer lands on
   * «Каталог»; omitted = default ACTIVE_TAB). */
  initialTab?: string;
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

// Owner 2026-12-29: double Back press at the catalog root exits the app within
// this window; the first press shows the in-app hint instead of a dialog.
const EXIT_BACK_WINDOW_MS = 2000;

/** Header block height (styles.header: marginTop 12 + height 44) - the detail
 * overlay starts this far above CatalogScreen to cover the whole screen. */
const HOME_HEADER_BLOCK_HEIGHT = 12 + 44;

export function HomeScreen({ onOpenTorrServer, detailDeps, onToggleDevTools, initialTab }: Props) {
  const [activeTab, setActiveTab] = useState(initialTab ?? ACTIVE_TAB);
  // Owner design pass 2026-12-29: a catalog detail/person overlay hides the
  // bottom tab bar (immersive detail screen; «← Каталог»/Back closes it).
  const [overlayOpen, setOverlayOpen] = useState(false);
  // Owner 2026-12-30: «Моё» detail overlay - own stack and a lazily created
  // TMDB client (the overlay covers «Моё» and closes back to it).
  const [mineStack, setMineStack] = useState<BackStackState>(EMPTY_BACK_STACK);
  const mineClientRef = useRef<TmdbClient | null>(null);
  const [mineOpenError, setMineOpenError] = useState('');
  // Latest card request id and current tab: a pending open that resolves after
  // a tab switch must not pop a card over the newly selected tab.
  const mineOpenReqRef = useRef(0);
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;
  // One-shot genre request from the «Моё» detail card to the «Каталог» tab;
  // CatalogScreen consumes it on mount and clears it via the callback.
  const [catalogSeed, setCatalogSeed] = useState<{
    kind: MediaKind;
    genreId: number;
  } | null>(null);
  const mineOpen = mineStack.entries.length > 0;
  const anyOverlayOpen = overlayOpen || mineOpen;

  /** Close ONE entry of the «Моё» overlay stack (the layer that finished its
   * exit animation); a newer entry on top is never popped by an older exit. */
  function closeMineEntry(entry: BackStackEntry) {
    setMineStack((prev) => removeBackStackEntry(prev, entry));
  }

  async function openMineItem(item: {
    key: string;
    title: string;
    poster: string | null;
    year: string;
    rating: string;
  }): Promise<void> {
    const ref = chipRefFromKey(item.key);
    if (ref === null) return;
    const reqId = (mineOpenReqRef.current += 1);
    const stillCurrent = () =>
      mineOpenReqRef.current === reqId && activeTabRef.current === 'Моё';
    setMineOpenError('');
    let client = mineClientRef.current;
    if (client === null) {
      try {
        const key = await resolveTmdbKey();
        if (!stillCurrent()) return;
        if (key === undefined) {
          setMineOpenError('Нужен ключ TMDB: добавьте его в «Каталоге»');
          return;
        }
        client = await createMobileTmdbClient(key);
        if (!stillCurrent()) return;
        mineClientRef.current = client;
      } catch (error) {
        void error;
        if (stillCurrent()) setMineOpenError('Не удалось открыть карточку');
        return;
      }
    }
    if (!stillCurrent()) return;
    const chip: Chip = {
      key: item.key,
      kind: ref.kind,
      title: item.title,
      year: item.year,
      date: '',
      rawDate: '',
      watching: '',
      rating: item.rating,
      poster: item.poster,
      gradient: '',
    };
    setMineStack(nextBackStack(EMPTY_BACK_STACK, 'pushChip', chip));
  }
  // Owner 2026-12-29: «Каталог и подборки» - catalog-only settings block in
  // the Настройки tab; CatalogScreen reads them on mount (tab switch remounts).
  const [catalogSettings, setCatalogSettings] = useState<CatalogSettings>(DEFAULT_CATALOG_SETTINGS);
  // A late initial load must not overwrite a setting the user already edited
  // (CodeRabbit PR #95).
  const settingsEditedRef = useRef(false);
  useEffect(() => {
    let cancelled = false;
    loadCatalogSettings()
      .then((s) => {
        if (!cancelled && !settingsEditedRef.current) {
          setCatalogSettings(s);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);
  function updateCatalogSettings(patch: Partial<CatalogSettings>) {
    settingsEditedRef.current = true;
    const next = { ...catalogSettings, ...patch };
    setCatalogSettings(next);
    saveCatalogSettings(next).catch(() => undefined);
  }
  // Owner 2026-12-29: Android hardware Back hierarchy. Sheet handlers (in
  // CatalogScreen) and detail/person screens register later, so they receive
  // Back first; this handler covers the rest: a non-catalog tab returns to
  // «Каталог», and at the catalog root a double press within 2 s exits after
  // showing an in-app hint.
  const lastBackRef = useRef(0);
  const hintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [backHint, setBackHint] = useState(false);
  // Ref, not an effect dependency: re-registering on overlayOpen would move
  // this listener AFTER the detail screen's listener and steal its Back.
  const overlayOpenRef = useRef(overlayOpen);
  overlayOpenRef.current = overlayOpen;
  const mineOpenRef = useRef(mineOpen);
  mineOpenRef.current = mineOpen;
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (mineOpenRef.current) {
        // The mine overlay screens handle Back themselves (registered later).
        return true;
      }
      if (activeTab !== 'Каталог') {
        setActiveTab('Каталог');
        return true;
      }
      if (overlayOpenRef.current) {
        // Detail/person screens handle Back themselves; never arm the exit
        // timer while one of them is open.
        return true;
      }
      const now = Date.now();
      if (now - lastBackRef.current <= EXIT_BACK_WINDOW_MS) {
        lastBackRef.current = 0;
        setBackHint(false);
        BackHandler.exitApp();
        return true;
      }
      lastBackRef.current = now;
      setBackHint(true);
      if (hintTimerRef.current !== null) {
        clearTimeout(hintTimerRef.current);
      }
      hintTimerRef.current = setTimeout(() => {
        setBackHint(false);
        hintTimerRef.current = null;
      }, EXIT_BACK_WINDOW_MS);
      return true;
    });
    return () => sub.remove();
  }, [activeTab]);
  useEffect(() => {
    // Any tab change cancels a pending «Моё» card open.
    mineOpenReqRef.current += 1;
    // Hide the exit hint on any tab change and clear a pending timer on unmount.
    setBackHint(false);
    return () => {
      // Unmount also cancels a pending «Моё» card open (CodeRabbit PR #95).
      mineOpenReqRef.current += 1;
      if (hintTimerRef.current !== null) {
        clearTimeout(hintTimerRef.current);
        hintTimerRef.current = null;
      }
    };
  }, [activeTab]);
  return (
    <View style={styles.container}>
      {/* Owner 2026-12-29: a detail/person overlay is full screen and covers
          the header. The header stays in layout (inert under the overlay) so
          the catalog grid under the card never shifts when the card opens or
          slides out - the previous screen is visible without a jump. */}
      <View
        style={styles.header}
        pointerEvents={anyOverlayOpen ? 'none' : 'auto'}
        importantForAccessibility={anyOverlayOpen ? 'no-hide-descendants' : 'auto'}
      >
        <Pressable onLongPress={onToggleDevTools} hitSlop={12}>
          <Logo size={28} />
        </Pressable>
        <View style={styles.headerRight}>
          {/* Owner 2026-12-29: the catalog search loupe merged into the
              «Поиск и фильтры» sheet (catalog top row), so the header keeps
              only the account icon. */}
          <View style={styles.searchIcon}>
            {/* Account icon (owner 2026-12-25): head circle + shoulders arc,
                2px muted strokes like the other nav icons. */}
            <View style={styles.accountHead} />
            <View style={styles.accountBody} />
          </View>
        </View>
      </View>

      {activeTab === 'Каталог' ? (
        <CatalogScreen
          detailDeps={detailDeps}
          onOverlayOpenChange={setOverlayOpen}
          overlayTopInset={HOME_HEADER_BLOCK_HEIGHT}
          initialGenre={catalogSeed}
          onInitialGenreConsumed={() => setCatalogSeed(null)}
        />
      ) : activeTab === 'Настройки' ? (
        // Task 16 (spec §6): «Экран всегда доступен из HomeScreen» - the
        // TorrServer entry lives in the settings tab (builder's pick).
        <View style={styles.settings}>
          <Text style={styles.sectionTitle}>Настройки</Text>
          <Pressable style={styles.settingsRow} onPress={onOpenTorrServer}>
            <Text style={styles.settingsRowText}>TorrServer</Text>
          </Pressable>
          {/* Owner 2026-12-29: catalog-only settings block. */}
          <Text style={styles.settingsBlockTitle}>Каталог и подборки</Text>
          <View style={styles.settingsCard}>
            <Text style={styles.settingsLabel}>Элементов в ряду «В тренде»</Text>
            <View style={styles.optionRow}>
              {ROW_COUNT_OPTIONS.map((n) => {
                const active = catalogSettings.rowCount === n;
                return (
                  <Pressable
                    key={n}
                    onPress={() => updateCatalogSettings({ rowCount: n })}
                    style={[styles.optionChip, active ? styles.optionChipActive : null]}
                    accessibilityRole="button"
                    accessibilityLabel={`Элементов в ряду: ${n}`}
                    accessibilityState={{ selected: active }}
                  >
                    <Text style={[styles.optionText, active ? styles.optionTextActive : null]}>
                      {n}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
          <View style={styles.settingsCard}>
            <Text style={styles.settingsLabel}>Элементов за загрузку ленты</Text>
            <View style={styles.optionRow}>
              {PAGE_SIZE_OPTIONS.map((n) => {
                const active = catalogSettings.pageSize === n;
                return (
                  <Pressable
                    key={n}
                    onPress={() => updateCatalogSettings({ pageSize: n })}
                    style={[styles.optionChip, active ? styles.optionChipActive : null]}
                    accessibilityRole="button"
                    accessibilityLabel={`Элементов за загрузку: ${n}`}
                    accessibilityState={{ selected: active }}
                  >
                    <Text style={[styles.optionText, active ? styles.optionTextActive : null]}>
                      {n}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        </View>
      ) : activeTab === 'Моё' ? (
        // Plan 2026-12-29 (spec §4) + owner 2026-12-30: «Продолжить» (watch
        // history) and «Избранное» from the local stores; cards open detail.
        <MineTab
          onOpenItem={(item) => void openMineItem(item)}
          error={mineOpenError}
        />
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

      {/* Bottom bar hides while an overlay is open: it is drawn after the
          catalog in z-order and would cover the sliding card. It is absolute
          (not in layout flow), so hiding it does not shift the grid. */}
      {!anyOverlayOpen ? (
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
      ) : null}
      {mineOpen && mineClientRef.current !== null ? (
        <CatalogOverlayStack
          entries={mineStack.entries}
          client={mineClientRef.current}
          deps={detailDeps}
          onClose={closeMineEntry}
          onOpenChip={(chip) => setMineStack((prev) => nextBackStack(prev, 'pushChip', chip))}
          onOpenPerson={(person) =>
            setMineStack((prev) => nextBackStack(prev, 'pushPerson', person))
          }
          onOpenCollection={(collection) =>
            setMineStack((prev) => nextBackStack(prev, 'pushCollection', collection))
          }
          onSelectGenre={(kind, genreId) => {
            setMineStack(EMPTY_BACK_STACK);
            setCatalogSeed({ kind, genreId });
            setActiveTab('Каталог');
          }}
        />
      ) : null}
      {backHint ? (
        <View style={styles.backHint} pointerEvents="none">
          <Text style={styles.backHintText}>Нажмите «Назад» ещё раз для выхода</Text>
        </View>
      ) : null}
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

/** Minimal display fields shared by FavoriteRecord and HistoryRecord. */
type MineCardItem = Pick<FavoriteRecord, 'key' | 'poster' | 'title' | 'year' | 'rating'>;

/** One «Моё» row: title + horizontal cards; a tap opens the detail card,
 * «×» removes one record. An optional «Очистить» sits in the row header. */
function MineRow({
  title,
  items,
  onOpenItem,
  onRemoveItem,
  removeHint,
  onClear,
}: {
  title: string;
  items: MineCardItem[];
  onOpenItem: (item: MineCardItem) => void;
  onRemoveItem: (item: MineCardItem) => void;
  /** Accessibility hint for «×»: «Удалить из истории» / «Убрать из избранного». */
  removeHint: string;
  onClear?: () => void;
}) {
  return (
    <View style={styles.favoritesSection}>
      <View style={styles.mineRowHeader}>
        <Text style={styles.mineRowTitle}>{title}</Text>
        {onClear !== undefined ? (
          <Pressable
            onPress={onClear}
            hitSlop={8}
            style={({ pressed }) => [styles.mineClear, pressed ? styles.cardPressed : null]}
            accessibilityRole="button"
            accessibilityLabel={'Очистить: ' + title}
          >
            <Text style={styles.mineClearText}>Очистить</Text>
          </Pressable>
        ) : null}
      </View>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.rowScroll}
        contentContainerStyle={styles.rowContent}
      >
        {items.map((item) => (
          <View key={item.key} style={styles.card}>
            <Pressable
              style={({ pressed }) => [pressed ? styles.cardPressed : null]}
              onPress={() => onOpenItem(item)}
              accessibilityRole="button"
              accessibilityLabel={item.title}
            >
              {item.poster !== null ? (
                <Image source={{ uri: item.poster }} style={styles.posterImage} resizeMode="cover" />
              ) : (
                <View style={styles.poster} />
              )}
              <Text style={styles.cardTitle} numberOfLines={1}>
                {item.title}
              </Text>
              <Text style={styles.cardYear}>{item.year}</Text>
            </Pressable>
            <Pressable
              onPress={() => onRemoveItem(item)}
              hitSlop={6}
              style={({ pressed }) => [styles.cardRemove, pressed ? styles.cardPressed : null]}
              accessibilityRole="button"
              accessibilityLabel={removeHint + ': ' + item.title}
            >
              <Text style={styles.cardRemoveText}>×</Text>
            </Pressable>
          </View>
        ))}
      </ScrollView>
    </View>
  );
}

/** Confirmation dialog for clearing the watch history (same overlay/card
 * pattern as AuthModal; Modal handles the Android Back key). */
function ClearHistoryModal({
  visible,
  onCancel,
  onConfirm,
}: {
  visible: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={onCancel}
    >
      <View style={styles.confirmOverlay}>
        <View style={styles.confirmCard}>
          <Text style={styles.confirmTitle}>Очистить историю?</Text>
          <Text style={styles.confirmText}>Все записи блока «Продолжить» будут удалены.</Text>
          <OmpButton label="Очистить" onPress={onConfirm} />
          <Pressable
            onPress={onCancel}
            style={({ pressed }) => [styles.confirmCancel, pressed ? styles.cardPressed : null]}
            accessibilityRole="button"
            accessibilityLabel="Отмена"
          >
            <Text style={styles.confirmCancelText}>Отмена</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

/**
 * Plan 2026-12-29 (spec §4): «Моё» tab - the real lists from the local stores
 * (records carry display fields next to the key, so the tab paints offline
 * without a TMDB key and no batch-fetch on render). Owner 2026-12-30:
 * «Продолжить» (watch history, newest first) above «Избранное».
 * Empty state «Пока пусто» when both lists are empty.
 */
function MineTab({
  onOpenItem,
  error,
}: {
  onOpenItem: (item: MineCardItem) => void;
  error: string;
}) {
  const [favorites, setFavorites] = useState<FavoriteRecord[]>(() => getFavorites());
  const [history, setHistory] = useState(() => getHistory());
  const [clearOpen, setClearOpen] = useState(false);

  // Re-render on every change (the detail screen writes both stores).
  useEffect(() => subscribeFavorites(() => setFavorites(getFavorites())), []);
  useEffect(() => subscribeHistory(() => setHistory(getHistory())), []);

  if (favorites.length === 0 && history.length === 0) {
    return (
      <View style={styles.favoritesEmpty}>
        {error !== '' ? <Text style={styles.mineError}>{error}</Text> : null}
        <Text style={styles.favoritesEmptyText}>Пока пусто</Text>
      </View>
    );
  }

  return (
    <>
      <ScrollView style={styles.scroll} showsVerticalScrollIndicator={false}>
        {error !== '' ? <Text style={styles.mineError}>{error}</Text> : null}
        {history.length > 0 ? (
          <MineRow
            title="Продолжить"
            items={history}
            onOpenItem={onOpenItem}
            onRemoveItem={(item) => removeHistory(item.key)}
            removeHint="Удалить из истории"
            onClear={() => setClearOpen(true)}
          />
        ) : null}
        {favorites.length > 0 ? (
          <MineRow
            title="Избранное"
            items={favorites}
            onOpenItem={onOpenItem}
            onRemoveItem={(item) => removeFavorite(item.key)}
            removeHint="Убрать из избранного"
          />
        ) : null}
        <View style={styles.scrollBottomSpacer} />
      </ScrollView>
      <ClearHistoryModal
        visible={clearOpen}
        onCancel={() => setClearOpen(false)}
        onConfirm={() => {
          clearHistory();
          setClearOpen(false);
        }}
      />
    </>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  // Owner 2026-12-29: double-back exit hint above the bottom bar.
  backHint: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 76,
    alignItems: 'center',
  },
  backHintText: {
    backgroundColor: colors.surface,
    color: colors.text,
    fontSize: fontSize.sm,
    fontWeight: fontWeight.medium,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: radius.sm,
    overflow: 'hidden',
  },
  header: {
    height: 44,
    marginTop: 12,
    marginHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  headerRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
  },
  searchIcon: {
    width: 24,
    height: 24,
    alignItems: 'center',
    justifyContent: 'center',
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
  // Owner 2026-12-29: «Каталог и подборки» block (catalog-only settings).
  settingsBlockTitle: {
    color: colors.muted,
    fontSize: fontSize.base,
    fontWeight: fontWeight.semibold,
    marginTop: 6,
  },
  settingsCard: {
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    padding: 12,
    gap: 8,
  },
  settingsLabel: {
    color: colors.text,
    fontSize: fontSize.lg,
    fontWeight: fontWeight.medium,
  },
  optionRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  optionChip: {
    height: 26,
    paddingHorizontal: 10,
    borderRadius: radius.sm,
    backgroundColor: colors.bg,
    alignItems: 'center',
    justifyContent: 'center',
  },
  optionChipActive: {
    backgroundColor: colors.accent,
  },
  optionText: {
    color: colors.muted,
    fontSize: fontSize.sm,
    lineHeight: 14,
    includeFontPadding: false,
    textAlignVertical: 'center',
    fontWeight: fontWeight.medium,
  },
  optionTextActive: {
    color: colors.onAccent,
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
  mineRowHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginHorizontal: 16,
    marginBottom: 10,
  },
  mineRowTitle: {
    color: colors.text,
    fontSize: fontSize.xl,
    fontWeight: fontWeight.bold,
  },
  mineClear: {
    borderRadius: radius.sm,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  mineClearText: {
    color: colors.muted,
    fontSize: fontSize.md,
    fontWeight: fontWeight.semibold,
  },
  cardRemove: {
    position: 'absolute',
    top: 4,
    right: 4,
    width: 24,
    height: 24,
    borderRadius: radius.sm,
    backgroundColor: colors.bg,
    borderWidth: 1,
    borderColor: colors.surface,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cardRemoveText: {
    color: colors.text,
    fontSize: fontSize.xxl,
    lineHeight: 18,
    includeFontPadding: false,
    fontWeight: fontWeight.semibold,
  },
  confirmOverlay: {
    flex: 1,
    backgroundColor: colors.overlay,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
  },
  confirmCard: {
    alignSelf: 'stretch',
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    padding: 16,
    gap: 12,
  },
  confirmTitle: {
    color: colors.text,
    fontSize: fontSize.title,
    fontWeight: fontWeight.bold,
  },
  confirmText: {
    color: colors.muted,
    fontSize: fontSize.base,
    lineHeight: 17,
  },
  confirmCancel: {
    height: 44,
    backgroundColor: colors.bg,
    borderRadius: radius.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
  confirmCancelText: {
    color: colors.muted,
    fontSize: fontSize.xl,
    fontWeight: fontWeight.semibold,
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
  cardPressed: {
    opacity: 0.7,
  },
  mineError: {
    color: colors.danger,
    fontSize: fontSize.sm,
    marginHorizontal: 16,
    marginTop: 8,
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
    borderRadius: radius.sm,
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
  // Plan 2026-12-29 (Task 5): «Моё» tab - empty state + real-poster card.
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
    // Task 5 (catalog redesign): frosted-look bar - solid surface token (no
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