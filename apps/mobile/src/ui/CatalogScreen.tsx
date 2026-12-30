/**
 * Catalog screen - TMDB feed for the «Каталог» bottom-bar tab (spec
 * docs/superpowers/specs/2026-12-25-mobile-catalog-tmdb-design.md, option A:
 * owner-entered device key). Reuses apps/client tmdb core via
 * createMobileTmdbClient; paged discover feed with infinite scroll (owner
 * 2026-12-25; core untouched - data/tmdb-{trending,discover,people}.ts).
 * Owner 2026-12-25 (rev 2): the old title spot carries the control row -
 * modes Фильмы/Сериалы/Люди, Поиск (variant pending owner choice, no-op),
 * sorting cycle, genre filter panel, and four grid layouts (owner grid task:
 * 2 per row / 3 per row / detailed list / simple list). States per owner
 * decision 2026-12-25: no-key form WITHOUT skeleton grid; skeleton only while
 * a key exists and data loads; error offers retry; empty when the feed
 * returns nothing.
 * Plan 2026-12-29 (Task 5): people tiles open PersonDetailScreen (spec §1);
 * the detail overlay is a chip stack (catalog-stack helper) - «Похожее» and
 * «Известно по» taps push, close pops one level (stack top first, person
 * last).
 */
import { useEffect, useRef, useState, type ReactElement } from 'react';
import {
  Animated,
  BackHandler,
  Dimensions,
  Easing,
  FlatList,
  Image,
  Keyboard,
  KeyboardAvoidingView,
  Linking,
  PanResponder,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { colors, fontSize, fontWeight, radius } from './tokens';
import { OmpButton, OmpInput } from './components';
import { createMobileTmdbClient } from '../data/tmdb-client';
import { isTmdbNetworkError } from '../data/tmdb-network';
import { OfflineNotice } from './OfflineNotice';
import { resolveTmdbKey, saveTmdbKey } from '../data/tmdb-key';
import { fetchPeoplePage } from '../data/tmdb-people';
import type { PersonCard } from '../data/tmdb-people';
import {
  fetchDiscoverPage,
  fetchGenres,
  SORT_LABELS,
  SORT_ORDER,
} from '../data/tmdb-discover';
import type { GenreOption, SortId } from '../data/tmdb-discover';
import { fetchSearchMultiPage, fetchSearchPage } from '../data/tmdb-search';
import {
  HOME_RAILS,
  fetchHomeSections,
  type HomeRailId,
  type HomeSection,
} from '../data/tmdb-home';
import { fetchPageBatch } from '../data/page-batch';
import { genreNames } from '../data/chip-genres';
import {
  DEFAULT_CATALOG_SETTINGS,
  pagesPerLoad,
  type CatalogSettings,
} from '../data/catalog-settings';
import { loadCatalogSettings } from '../data/catalog-settings-store';
import type { Chip, MediaKind } from '../../../client/src/tmdb/catalog';
import type { TmdbClient } from '../../../client/src/tmdb/client';
import type { DetailCollection } from '../data/tmdb-details';
import type { DetailDeps } from './CatalogDetailScreen';
import { CatalogOverlayStack } from './CatalogOverlayStack';
import { capitalizeFirst, truncateByWords } from './card-title';
import { ModeSegments } from './ModeSegments';
import { HeroCarousel } from './HeroCarousel';
import { pickHeroChips } from './catalog-hero';
import {
  EMPTY_BACK_STACK,
  nextBackStack,
  removeBackStackEntry,
  type BackStackEntry,
  type BackStackState,
} from './catalog-stack';
import { pinchGridStep } from './catalog-pinch';
import {
  decadeRange,
  parseYearRange,
  type YearRange,
} from '../data/year-range';

type Phase =
  | { name: 'boot' }
  | { name: 'noKey' }
  | { name: 'loading' }
  | { name: 'ready' }
  | { name: 'empty' }
  | { name: 'error'; offline: boolean };

type Mode = 'trending' | 'films' | 'series' | 'people';

type GridMode = 'cols2' | 'cols3' | 'detailed' | 'simple';

// «В тренде» (owner 2026-12-25: named instead of «Все») mirrors the TMDB
// home-page feed: /trending/all/week, mixed movies+tv, popularity order.
const MODES: Array<{ id: Mode; label: string }> = [
  { id: 'trending', label: 'В тренде' },
  { id: 'films', label: 'Фильмы' },
  { id: 'series', label: 'Сериалы' },
  { id: 'people', label: 'Люди' },
];

// Owner grid task 2026-12-25: four display layouts, cycled by «Сетка».
const GRID_MODES: GridMode[] = ['cols2', 'cols3', 'detailed', 'simple'];
const GRID_LABELS: Record<GridMode, string> = {
  cols2: '2',
  cols3: '3',
  detailed: 'подробно',
  simple: 'список',
};

const TMDB_SIGNUP_URL = 'https://www.themoviedb.org/settings/api';
const TMDB_ATTRIBUTION =
  'This product uses the TMDB API but is not endorsed or certified by TMDB.';

// Owner 2026-12-25: decade «Год» filter, mirroring the themoviedb.org/movie
// and /tv pages (release-date window via discover).
const DECADES: number[] = [2020, 2010, 2000, 1990, 1980, 1970];

const GRID_PADDING = 16;
const GRID_GAP = 8;
// Owner 2026-12-29: «подробно» rows - thumbnail matches the two text lines
// (title/year + rating/genre, 38 dp) and at most this many genres are shown.
const DETAILED_THUMB_WIDTH = 26;
const DETAILED_THUMB_HEIGHT = 38;
const DETAILED_GENRES = 3;
// Mobile UI audit FIX-15: the window width is read per render inside the
// component below - a module-load Dimensions constant goes stale on window
// resize. No subscription added (phone grids never resize; the read simply
// follows any orientation/size change).

// «В тренде» layout: hero + horizontal rails; row tiles are the spec's
// 52×76 posters, the snap step is tile + gap.
// Hero chip count - mirrors HeroCarousel's internal cap (pickHeroChips caps
// at 5 too); used to dedupe the hero chips out of the rows.
const HERO_CHIP_COUNT = 5;
const ROW_TILE_WIDTH = 52;
const ROW_TILE_HEIGHT = 76;
const ROW_SNAP_STEP = ROW_TILE_WIDTH + GRID_GAP;
/** Fixed title budgets (simplified follow-up 2026-12-29): constants for the
 * default 3-column card (~17 chars per line), NOT derived from cardWidth -
 * truncation happens only on word boundaries (card-title.ts).
 * TITLE_MAX_CHARS raised 32 -> 34 after the design review (item 5).
 * Owner 2026-12-29: the original title is no longer shown on cards (kept only
 * for search), so its constants were removed. */
const TITLE_MAX_CHARS = 34;

type GridItem = { kind: 'chip'; chip: Chip } | { kind: 'person'; person: PersonCard };

/** Icon for the «Сетка» switcher (owner fix 2026-12-29): 2 columns (two
 * tall bars), 3 columns (three bars), «подробно» (rows: poster thumb + line),
 * «список» (three full lines). Pure Views - no icon library in the app. */
function GridGlyph({ mode }: { mode: GridMode }) {
  if (mode === 'cols2') {
    return (
      <View style={[styles.glyphBox, styles.glyphRowGap]}>
        <View style={styles.glyphCol} />
        <View style={styles.glyphCol} />
      </View>
    );
  }
  if (mode === 'cols3') {
    return (
      <View style={[styles.glyphBox, styles.glyphRowGap]}>
        <View style={styles.glyphColNarrow} />
        <View style={styles.glyphColNarrow} />
        <View style={styles.glyphColNarrow} />
      </View>
    );
  }
  if (mode === 'detailed') {
    return (
      <View style={styles.glyphRows}>
        {[0, 1, 2].map((i) => (
          <View key={i} style={styles.glyphRow}>
            <View style={styles.glyphThumb} />
            <View style={styles.glyphRowLine} />
          </View>
        ))}
      </View>
    );
  }
  return (
    <View style={styles.glyphRows}>
      {[0, 1, 2].map((i) => (
        <View key={i} style={styles.glyphFullLine} />
      ))}
    </View>
  );
}

/** Chip inside the filter sheet: dark pill on the surface sheet, accent when
 * selected. */
function SheetChip({
  label,
  active,
  onPress,
}: {
  label: string;
  active: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      style={[styles.filterChip, styles.sheetChip, active ? styles.filterChipActive : null]}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityState={{ selected: active }}
    >
      <Text style={[styles.filterText, active ? styles.filterTextActive : null]}>{label}</Text>
    </Pressable>
  );
}

/** Sort icon: two arrows (up + down), pure Views. */
function SortGlyph({ color }: { color: string }) {
  return (
    <View style={styles.sortGlyph}>
      <View style={styles.sortCol}>
        <View style={[styles.sortUp, { borderBottomColor: color }]} />
        <View style={[styles.sortShaft, { backgroundColor: color }]} />
      </View>
      <View style={styles.sortCol}>
        <View style={[styles.sortShaft, { backgroundColor: color }]} />
        <View style={[styles.sortDown, { borderTopColor: color }]} />
      </View>
    </View>
  );
}

/** Filter icon: funnel bars (wide -> narrow), pure Views. */
function FilterGlyph({ color }: { color: string }) {
  return (
    <View style={styles.filterGlyph}>
      <View style={[styles.filterBarWide, { backgroundColor: color }]} />
      <View style={[styles.filterBarMid, { backgroundColor: color }]} />
      <View style={[styles.filterBarShort, { backgroundColor: color }]} />
    </View>
  );
}

/** Search icon: loupe (ring + handle), pure Views. */
function SearchGlyph({ color }: { color: string }) {
  return (
    <View style={styles.searchGlyph}>
      <View style={[styles.searchLens, { borderColor: color }]} />
      <View style={[styles.searchHandle, { backgroundColor: color }]} />
    </View>
  );
}

function touchDistance(touches: readonly { pageX: number; pageY: number }[]): number {
  const a = touches[0];
  const b = touches[1];
  if (a === undefined || b === undefined) {
    return 0;
  }
  return Math.hypot(a.pageX - b.pageX, a.pageY - b.pageY);
}

function kindForMode(mode: Mode): MediaKind | null {
  if (mode === 'films') {
    return 'movie';
  }
  if (mode === 'series') {
    return 'tv';
  }
  return null;
}

interface CatalogProps {
  /** Plan 2026-12-28: watch-flow dependencies for the detail window,
   * threaded from the App composition root. */
  detailDeps: DetailDeps;
  /** Owner design pass 2026-12-29: tells HomeScreen whether a detail/person
   * overlay is open, so the bottom tab bar hides on detail screens. */
  onOverlayOpenChange?: (open: boolean) => void;
  /** Height of the Home header block above this screen: the detail overlay
   * starts this far higher so the card covers the whole screen (from y = 0)
   * while the header stays in layout behind it (no grid jump on swipe). */
  overlayTopInset?: number;
  /** Owner 2026-12-30: open a genre from another tab («Моё» detail genre
   * chip) - starts in the matching mode with that genre selected. */
  initialGenre?: { kind: MediaKind; genreId: number } | null;
  /** Called once after initialGenre was applied to the initial state, so the
   * parent can clear it and later tab switches open the default feed. */
  onInitialGenreConsumed?: () => void;
}

export function CatalogScreen({
  detailDeps,
  onOverlayOpenChange,
  overlayTopInset = 0,
  initialGenre = null,
  onInitialGenreConsumed,
}: CatalogProps) {
  const [phase, setPhase] = useState<Phase>({ name: 'boot' });
  // Plan 2026-12-29 (Task 5, spec «Approaches» stack): the open overlay is a
  // chip stack + the person behind it; every transition goes through the
  // catalog-stack helper (empty stack + null person = closed).
  const [backStack, setBackStack] = useState<BackStackState>(EMPTY_BACK_STACK);
  const [mode, setMode] = useState<Mode>(
    initialGenre === null ? 'trending' : initialGenre.kind === 'movie' ? 'films' : 'series',
  );
  const [gridMode, setGridMode] = useState<GridMode>('cols3');
  const [sortId, setSortId] = useState<SortId>('popularity');
  const [filterOpen, setFilterOpen] = useState(false);
  const [sortOpen, setSortOpen] = useState(false);
  const [genres, setGenres] = useState<GenreOption[]>([]);
  const [genresStale, setGenresStale] = useState(false);
  const [selectedGenre, setSelectedGenre] = useState<number | null>(
    initialGenre === null ? null : initialGenre.genreId,
  );
  // Kind the selected genre id belongs to (a seeded genre exists before the
  // genre list is loaded; tracking it separately keeps pagination on the same
  // filter as page 1 after a kind switch, CodeRabbit PR #95).
  const selectedGenreKindRef = useRef<MediaKind | null>(
    initialGenre === null ? null : initialGenre.kind,
  );
  // Clear the one-shot initial genre after the initial state above consumed it.
  const initialGenreConsumedRef = useRef(false);
  useEffect(() => {
    if (initialGenre !== null && !initialGenreConsumedRef.current) {
      initialGenreConsumedRef.current = true;
      onInitialGenreConsumed?.();
    }
  }, [initialGenre, onInitialGenreConsumed]);
  const [decade, setDecade] = useState<number | null>(null);
  // Owner 2026-12-29: custom «Год» typed by the user (one year or a range);
  // mutually exclusive with the decade chips.
  const [yearRange, setYearRange] = useState<YearRange | null>(null);
  const [yearDraft, setYearDraft] = useState('');
  const activeRange = yearRange ?? (decade !== null ? decadeRange(decade) : null);
  // Latest values for boot(): it runs from the mount effect, so it must read
  // the CURRENT filters when the client becomes ready (CodeRabbit PR #95).
  const selectedGenreRef = useRef(selectedGenre);
  selectedGenreRef.current = selectedGenre;
  const sortIdRef = useRef(sortId);
  sortIdRef.current = sortId;
  const activeRangeRef = useRef(activeRange);
  activeRangeRef.current = activeRange;
  // Owner 2026-12-29: «Поиск» merged into the «Поиск и фильтры» sheet -
  // searchQuery is the applied title query, searchDraft is what is typed.
  // Search and the genre/year filters are mutually exclusive.
  const [searchQuery, setSearchQuery] = useState('');
  const searchQueryRef = useRef(searchQuery);
  searchQueryRef.current = searchQuery;
  const [searchDraft, setSearchDraft] = useState('');
  // Flips true once the TMDB client exists: effects that need the client
  // (detailed-mode genres) re-run then (CodeRabbit PR #95).
  const [clientReady, setClientReady] = useState(false);
  // Owner 2026-12-29: «В тренде» shows TMDB home-page style rails with
  // headings (data/tmdb-home.ts), each fetched in full on open.
  const [homeRails, setHomeRails] = useState<HomeSection[]>([]);
  // Rails that failed in the current «В тренде» load; a separate message
  // with «Повторить» (not the stale notice) tells the user about them.
  const [homeMissing, setHomeMissing] = useState<HomeRailId[]>([]);
  const [homeMissingOffline, setHomeMissingOffline] = useState(false);
  const [homeRetrying, setHomeRetrying] = useState(false);
  // Owner 2026-12-29: catalog-only settings («Каталог и подборки» block in the
  // Настройки tab) - posters per «В тренде» rail and cards per feed load.
  // Settings are read on mount (tab switch remounts CatalogScreen).
  const [catalogSettings, setCatalogSettings] = useState<CatalogSettings>(DEFAULT_CATALOG_SETTINGS);
  const catalogSettingsRef = useRef(catalogSettings);
  catalogSettingsRef.current = catalogSettings;
  const [keyDraft, setKeyDraft] = useState('');
  const [formError, setFormError] = useState('');
  const [busy, setBusy] = useState(false);
  // Poster URLs that failed to load fall back to the empty-poster placeholder.
  const [failedPosters, setFailedPosters] = useState<ReadonlySet<string>>(new Set());
  // Paged feed state (infinite scroll, owner 2026-12-25).
  const [chips, setChips] = useState<Chip[]>([]);
  const [page, setPage] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState(false);
  const [moreOffline, setMoreOffline] = useState(false);
  // Owner 2026-12-30: true when the current media feed came from an expired
  // cache (per-screen; no shared store). People keep their own flag so a mode
  // switch does not lose or borrow the notice (CodeRabbit PR #95).
  const [staleOffline, setStaleOffline] = useState(false);
  const [peopleStale, setPeopleStale] = useState(false);
  // People feed state (mode «Люди»).
  const [people, setPeople] = useState<PersonCard[]>([]);
  const [peoplePage, setPeoplePage] = useState(0);
  const [peopleHasMore, setPeopleHasMore] = useState(false);
  // Initial people load state (Greptile PR #79): the first page has no
  // FlatList footer yet, so its loading/error need dedicated flags and a
  // visible retry - previously a failed first load showed only «Пока нет
  // данных» with no way to retry.
  const [peopleLoading, setPeopleLoading] = useState(false);
  const [peopleError, setPeopleError] = useState(false);
  const [peopleOffline, setPeopleOffline] = useState(false);
  const peopleOfflineRef = useRef(false);
  // Genre list is per-kind (TMDB movie and TV genre ids differ); the ref
  // tracks which kind `genres` was fetched for so a kind switch refetches.
  const genresKindRef = useRef<MediaKind | null>(null);
  const genresStaleRef = useRef(false);
  genresStaleRef.current = genresStale;
  const clientRef = useRef<TmdbClient | null>(null);
  const seenRef = useRef<Set<string>>(new Set());
  const seenPeopleRef = useRef<Set<string>>(new Set());
  // Results kept by page (with their own stale flag) so a retried missing
  // page lands at its proper place in the feed order and the offline notice
  // is recalculated from the pages actually displayed (Greptile PR #95).
  const feedPagesRef = useRef<Map<number, { items: Chip[]; stale: boolean }>>(new Map());
  const peoplePagesRef = useRef<Map<number, { items: PersonCard[]; stale: boolean }>>(new Map());
  // Feed generation counter (Greptile PR #79): every feed change
  // (mode/sort/genre/decade/retry/boot) bumps it; async loads capture it
  // at start and discard late results, errors and pagination responses
  // once a newer feed began, so a pending films response can never
  // append into the series feed or overwrite its page state.
  const genRef = useRef(0);
  // CodeRabbit PR #79: boot() is called from the mount effect, whose
  // closure captures the FIRST render's mode; a mode selected before the
  // client was ready would be lost. modeRef always carries the latest
  // selection so the startup request matches what the user picked.
  const modeRef = useRef(mode);
  modeRef.current = mode;
  // Genre request identity (CodeRabbit PR #79): each fetchGenres call gets
  // an id; its response applies only while it still owns the genre state,
  // so a films response landing after a series switch cannot populate the
  // series panel with movie genres.
  const genreReqRef = useRef(0);
  // Pinch zoom (two fingers) steps the grid mode along GRID_MODES: spread ->
  // larger cards (towards cols2), pinch-in -> smaller cards (towards simple).
  const gridModeRef = useRef(gridMode);
  gridModeRef.current = gridMode;
  const pinchRef = useRef<{ dist: number; done: boolean } | null>(null);
  const pinchAllowedRef = useRef(false);
  const panRef = useRef<ReturnType<typeof PanResponder.create> | null>(null);
  if (panRef.current === null) {
    panRef.current = PanResponder.create({
      onStartShouldSetPanResponderCapture: (e) => e.nativeEvent.touches.length === 2,
      onMoveShouldSetPanResponderCapture: (e) => e.nativeEvent.touches.length === 2,
      onPanResponderGrant: (e) => {
        pinchRef.current =
          pinchAllowedRef.current && e.nativeEvent.touches.length >= 2
            ? { dist: touchDistance(e.nativeEvent.touches), done: false }
            : null;
      },
      onPanResponderMove: (e) => {
        const pinch = pinchRef.current;
        if (pinch === null || pinch.done || e.nativeEvent.touches.length < 2) {
          return;
        }
        const dist = touchDistance(e.nativeEvent.touches);
        if (pinch.dist <= 0) {
          pinch.dist = dist;
          return;
        }
        const step = pinchGridStep(dist / pinch.dist);
        if (step === 0) {
          return;
        }
        pinch.done = true;
        const next = GRID_MODES[GRID_MODES.indexOf(gridModeRef.current) + step];
        if (next !== undefined) {
          setGridMode(next);
        }
      },
      onPanResponderRelease: () => {
        pinchRef.current = null;
      },
      onPanResponderTerminate: () => {
        pinchRef.current = null;
      },
    });
  }
  const panHandlers = panRef.current.panHandlers;

  // Grid zoom animation (owner 2026-12-29): on a grid mode change the new
  // grid settles in from a slightly smaller scale with a fade, so pinch and
  // the grid button no longer jump. Larger cards (lower GRID_MODES index)
  // start closer to 1 (grow), smaller cards start a bit further away.
  const gridScale = useRef(new Animated.Value(1)).current;
  const gridFade = useRef(new Animated.Value(1)).current;
  const shownGridRef = useRef(gridMode);
  useEffect(() => {
    const prev = shownGridRef.current;
    if (prev === gridMode) {
      return;
    }
    shownGridRef.current = gridMode;
    const grew = GRID_MODES.indexOf(gridMode) < GRID_MODES.indexOf(prev);
    gridScale.setValue(grew ? 0.9 : 0.94);
    gridFade.setValue(0.4);
    const timing = { duration: 220, easing: Easing.out(Easing.cubic), useNativeDriver: true };
    Animated.parallel([
      Animated.timing(gridScale, { toValue: 1, ...timing }),
      Animated.timing(gridFade, { toValue: 1, ...timing }),
    ]).start();
  }, [gridMode, gridScale, gridFade]);

  // Layout metrics per grid mode (owner grid task 2026-12-25).
  // FIX-15: width read at render time (see the note above GRID_PADDING).
  const windowWidth = Dimensions.get('window').width;
  const columns = gridMode === 'cols2' ? 2 : gridMode === 'cols3' ? 3 : 1;
  const cardWidth =
    gridMode === 'cols2' || gridMode === 'cols3'
      ? (windowWidth - GRID_PADDING * 2 - GRID_GAP * (columns - 1)) / columns
      : 0;
  const posterHeight = cardWidth === 0 ? 0 : Math.round(cardWidth * 1.5);
  const showImages = gridMode === 'cols2' || gridMode === 'cols3' || gridMode === 'detailed';

  // Rebuild the media feed from its page map in ascending page order,
  // deduping keys while merging (CodeRabbit + Greptile PR #95).
  function rebuildChipsFromPages() {
    const seen = new Set<string>();
    const list: Chip[] = [];
    let stale = false;
    const pages = Array.from(feedPagesRef.current.entries()).sort((a, b) => a[0] - b[0]);
    for (const [, page] of pages) {
      if (page.stale) stale = true;
      for (const chip of page.items) {
        if (seen.has(chip.key)) continue;
        seen.add(chip.key);
        list.push(chip);
      }
    }
    seenRef.current = seen;
    setChips(list);
    setStaleOffline(stale);
  }

  function rebuildPeopleFromPages() {
    const seen = new Set<string>();
    const list: PersonCard[] = [];
    let stale = false;
    const pages = Array.from(peoplePagesRef.current.entries()).sort((a, b) => a[0] - b[0]);
    for (const [, page] of pages) {
      if (page.stale) stale = true;
      for (const p of page.items) {
        if (seen.has(p.key)) continue;
        seen.add(p.key);
        list.push(p);
      }
    }
    seenPeopleRef.current = seen;
    setPeople(list);
    setPeopleStale(stale);
  }

  /** Plan 2026-12-29 (Task 5; owner cleanup 2026-12-29 single ordered stack):
   * chip tiles/hero/«Похожее»/«Известно по» and cast tiles push a layer on
   * top (consecutive dedupe inside the helper), close pops one layer
   * (catalog-stack helper owns the order). */
  function openChip(chip: Chip) {
    setBackStack((prev) => nextBackStack(prev, 'pushChip', chip));
  }

  function openPerson(person: PersonCard) {
    setBackStack((prev) => nextBackStack(prev, 'pushPerson', person));
  }

  /** Owner 2026-12-30: collection block on a movie card pushes the collection
   * layer on top (Back returns to the movie card). */
  function openCollection(collection: DetailCollection) {
    setBackStack((prev) => nextBackStack(prev, 'pushCollection', collection));
  }

  /** Close ONE overlay entry (the layer that finished its exit animation);
   * a newer entry on top is never popped by an older layer's exit. */
  function closeOverlayEntry(entry: BackStackEntry) {
    setBackStack((prev) => removeBackStackEntry(prev, entry));
  }

  /** Owner design pass 2026-12-29: genre chip tap in the detail screen closes
   * the overlay and opens the same-kind catalog feed filtered by that genre
   * id (genre ids are per-kind: tv -> «Сериалы», movie -> «Фильмы»). */
  function selectGenreFromDetail(kind: MediaKind, genreId: number) {
    setBackStack(EMPTY_BACK_STACK);
    const nextMode: Mode = kind === 'tv' ? 'series' : 'films';
    setMode(nextMode);
    setSelectedGenre(genreId);
    selectedGenreKindRef.current = kind;
    // Genre and title search are mutually exclusive: drop the search.
    setSearchQuery('');
    setSearchDraft('');
    setFilterOpen(false);
    setMoreError(false);
    setMoreOffline(false);
    setPeopleError(false);
    setPeopleOffline(false);
    if (genresKindRef.current !== kind && clientRef.current !== null) {
      setGenres([]);
      setGenresStale(false);
      genresKindRef.current = kind;
      requestGenres(clientRef.current, kind);
    }
    void loadFeed(kind, sortId, genreId, activeRange, null);
  }

  // Owner 2026-12-29: merges several TMDB pages (fixed 20 items each) into
  // one feed load - see pagesPerLoad / «Элементов за загрузку ленты».
  async function fetchPages(
    count: number,
    startPage: number,
    fetchOne: (pageNo: number) => Promise<{ chips: Chip[]; hasMore: boolean; stale: boolean }>,
  ): Promise<{
    chips: Chip[];
    pages: Array<{ page: number; items: Chip[]; stale: boolean }>;
    hasMore: boolean;
    stale: boolean;
    nextPage: number | null;
    error: unknown;
  }> {
    const batch = await fetchPageBatch(count, startPage, async (pageNo) => {
      const res = await fetchOne(pageNo);
      return { items: res.chips, hasMore: res.hasMore, stale: res.stale };
    });
    return {
      chips: batch.items,
      pages: batch.pages,
      hasMore: batch.hasMore,
      stale: batch.stale,
      nextPage: batch.nextPage,
      error: batch.error,
    };
  }

  async function loadFeed(
    kind: MediaKind | 'trending',
    sort: SortId = sortId,
    genreId: number | null = selectedGenre,
    range: YearRange | null = activeRange,
    query: string | null = searchQuery === '' ? null : searchQuery,
  ) {
    const client = clientRef.current;
    if (client === null) {
      return;
    }
    // CodeRabbit PR #100: a stale genre list is revalidated on the next feed
    // reload; the current list stays visible while the request runs.
    if (kind !== 'trending' && genresKindRef.current === kind && genresStaleRef.current) {
      requestGenres(client, kind);
    }
    // This call opens a new feed generation: everything older is stale.
    const gen = (genRef.current += 1);
    setPhase({ name: 'loading' });
    seenRef.current = new Set();
    feedPagesRef.current = new Map();
    setChips([]);
    setHomeRails([]);
    setHomeMissing([]);
    setHomeMissingOffline(false);
    setHomeRetrying(false);
    setPage(0);
    setHasMore(false);
    setMoreError(false);
    setMoreOffline(false);
    setStaleOffline(false);
    try {
      let first: {
        chips: Chip[];
        pages: Array<{ page: number; items: Chip[]; stale: boolean }>;
        hasMore: boolean;
        stale: boolean;
        nextPage: number | null;
        error: unknown;
      };
      let loadedPages = 1;
      if (kind === 'trending') {
        if (query === null) {
          // Home rails: hero = first 5 of «Популярное сегодня», rows carry
          // their own headings; no vertical paging (rails are complete).
          const { sections, stale, missing, offline } = await fetchHomeSections(client);
          if (gen !== genRef.current) {
            return;
          }
          setHomeRails(sections);
          setHomeMissing(missing);
          setHomeMissingOffline(offline);
          const top = sections[0]?.chips ?? [];
          setChips(top);
          setStaleOffline(stale);
          setPhase(top.length === 0 ? { name: 'empty' } : { name: 'ready' });
          return;
        }
        const single = await fetchSearchMultiPage(client, query, 1);
        first = {
          ...single,
          pages: [{ page: 1, items: single.chips, stale: single.stale }],
          nextPage: null,
          error: null,
        };
      } else {
        // «Элементов за загрузку ленты»: pagesPerLoad TMDB pages per load.
        const pages = pagesPerLoad(catalogSettingsRef.current.pageSize);
        first = await fetchPages(pages, 1, (pageNo) =>
          query !== null
            ? fetchSearchPage(client, kind, query, pageNo)
            : fetchDiscoverPage(client, kind, sort, genreId, pageNo, range),
        );
        loadedPages = first.nextPage !== null ? first.nextPage - 1 : pages;
      }
      if (gen !== genRef.current) {
        return;
      }
      for (const page of first.pages) {
        feedPagesRef.current.set(page.page, { items: page.items, stale: page.stale });
      }
      rebuildChipsFromPages();
      setPage(loadedPages);
      setHasMore(first.hasMore);
      if (first.nextPage !== null) {
        // Part of the batch failed: show what loaded and retry from the
        // first missing page (Greptile PR #95).
        setMoreError(true);
        setMoreOffline(isTmdbNetworkError(first.error));
      }
      setPhase(first.chips.length === 0 ? { name: 'empty' } : { name: 'ready' });
    } catch (error) {
      if (gen !== genRef.current) {
        return;
      }
      setStaleOffline(false);
      setPhase({ name: 'error', offline: isTmdbNetworkError(error) });
    }
  }

  async function boot(apiKey: string) {
    // CodeRabbit PR #79: capture the feed generation this boot belongs to;
    // once a newer feed began (mode switch during boot), a superseded boot
    // must not replace the current screen with an error state.
    const gen = genRef.current;
    try {
      const client = await createMobileTmdbClient(apiKey);
      clientRef.current = client;
      setClientReady(true);
      // Mode-aware (Greptile PR #79): boot/retry reload the SELECTED feed
      // with the current sort/filters, not a hardcoded trending reset.
      // modeRef carries the LATEST selection (CodeRabbit PR #79): a mode
      // picked before the client was ready must win over the value captured
      // by the mount effect's boot closure.
      if (modeRef.current === 'people') {
        setPhase({ name: 'loading' });
        // Greptile PR #79 (round 4): capture the generation at the START of
        // the people request, not at boot entry - a mode switch during the
        // client await bumps genRef, so the boot-captured generation would be
        // stale and the phase would stay on 'loading' after loadPeople.
        const peopleGen = genRef.current;
        const ok = await loadPeople(1);
        if (peopleGen !== genRef.current) {
          return;
        }
        if (ok) {
          setPhase({ name: 'ready' });
        } else {
          setPhase({ name: 'error', offline: peopleOfflineRef.current });
        }
      } else {
        const currentMode = modeRef.current;
        const feed = currentMode === 'trending' ? 'trending' : kindForMode(currentMode);
        if (feed !== null) {
          const currentKind = kindForMode(currentMode);
          const genre =
            currentKind !== null && selectedGenreKindRef.current === currentKind
              ? selectedGenreRef.current
              : null;
          const query = searchQueryRef.current;
          await loadFeed(
            feed,
            sortIdRef.current,
            genre,
            activeRangeRef.current,
            query === '' ? null : query,
          );
        }
      }
    } catch (error) {
      if (gen !== genRef.current) {
        return;
      }
      setStaleOffline(false);
      setPhase({ name: 'error', offline: isTmdbNetworkError(error) });
    }
  }

  async function loadPeople(pageToLoad: number): Promise<boolean> {
    const client = clientRef.current;
    if (client === null) {
      return false;
    }
    // Generation guard (Greptile PR #79): a mode switch bumps genRef, so a
    // late people response must not append into the new feed's state.
    const gen = genRef.current;
    const pages = pagesPerLoad(catalogSettingsRef.current.pageSize);
    if (pageToLoad === 1) {
      setPeopleStale(false);
    }
    try {
      const batch = await fetchPageBatch(pages, pageToLoad, async (pageNo) => {
        const res = await fetchPeoplePage(client, pageNo);
        return { items: res.cards, hasMore: res.hasMore, stale: res.stale };
      });
      if (gen !== genRef.current) {
        return false;
      }
      for (const page of batch.pages) {
        peoplePagesRef.current.set(page.page, { items: page.items, stale: page.stale });
      }
      rebuildPeopleFromPages();
      if (batch.nextPage !== null) {
        // Keep the pages that loaded; the next load retries from the first
        // missing page instead of skipping results (Greptile PR #95).
        setPeoplePage(batch.nextPage - 1);
        setPeopleHasMore(true);
        setMoreError(true);
        setMoreOffline(isTmdbNetworkError(batch.error));
      } else {
        setPeoplePage(pageToLoad + pages - 1);
        setPeopleHasMore(batch.hasMore);
      }
      // Mobile UI audit FIX-1: a successful first page clears the people
      // error flag - the render order puts the peopleError branch BEFORE the
      // data branches, so a stale «Не удалось загрузить людей» overlay would
      // otherwise render over successfully loaded people rows (e.g. after a
      // retry that succeeded).
      if (pageToLoad === 1) {
        setPeopleError(false);
        setPeopleOffline(false);
      }
      return true;
    } catch (error) {
      if (gen !== genRef.current) {
        return false;
      }
      // First page failure with nothing rendered yet -> dedicated people
      // error state with a visible retry (no footer exists without rows).
      if (pageToLoad === 1 && people.length === 0) {
        setPeopleStale(false);
        setPeopleError(true);
        peopleOfflineRef.current = isTmdbNetworkError(error);
        setPeopleOffline(peopleOfflineRef.current);
      } else {
        setMoreError(true);
        setMoreOffline(isTmdbNetworkError(error));
      }
      return false;
    }
  }

  // Mobile UI audit FIX-12: synchronous re-entry guard for loadMore - the
  // loadingMore STATE alone can miss a same-flush re-entry (two onEndReached
  // calls landing before the state update renders); the ref is set before the
  // first await and cleared in finally.
  const loadInFlightRef = useRef(false);

  async function loadMore() {
    if (loadingMore) {
      return;
    }
    if (loadInFlightRef.current) {
      return;
    }
    // Generation guard (Greptile PR #79): capture the feed generation this
    // pagination belongs to; once a newer feed began (mode/sort/genre/
    // decade change, retry), drop the late response instead of appending
    // stale pages into it.
    const gen = genRef.current;
    if (mode === 'people') {
      if (!peopleHasMore) {
        return;
      }
      loadInFlightRef.current = true;
      setLoadingMore(true);
      setMoreError(false);
    setMoreOffline(false);
      try {
        await loadPeople(peoplePage + 1);
      } finally {
        loadInFlightRef.current = false;
        setLoadingMore(false);
      }
      return;
    }
    const client = clientRef.current;
    // «В тренде» home rails load fully on open - no vertical paging; a
    // trending SEARCH grid still pages through /search/multi.
    if (client === null || !hasMore || (mode === 'trending' && searchQuery === '')) {
      return;
    }
    loadInFlightRef.current = true;
    setLoadingMore(true);
    setMoreError(false);
    setMoreOffline(false);
    try {
      const pages = pagesPerLoad(catalogSettingsRef.current.pageSize);
      const next = page + 1;
      const res = await fetchPages(pages, next, (pageNo) =>
        mode === 'trending'
          ? fetchSearchMultiPage(client, searchQuery, pageNo)
          : searchQuery !== ''
            ? fetchSearchPage(client, kindForMode(mode) as MediaKind, searchQuery, pageNo)
            : fetchDiscoverPage(
              client,
              kindForMode(mode) as MediaKind,
              sortId,
              selectedGenre,
              pageNo,
              activeRange,
            ),
      );
      if (gen !== genRef.current) {
        return;
      }
      for (const page of res.pages) {
        feedPagesRef.current.set(page.page, { items: page.items, stale: page.stale });
      }
      rebuildChipsFromPages();
      if (res.nextPage !== null) {
        // A page in this batch failed: keep the pages that loaded and retry
        // from the first missing page on the next load (Greptile PR #95).
        setPage(res.nextPage - 1);
        setHasMore(true);
        setMoreError(true);
        setMoreOffline(isTmdbNetworkError(res.error));
      } else {
        setPage(next + pages - 1);
        setHasMore(res.hasMore);
      }
    } catch (error) {
      void error;
      if (gen !== genRef.current) {
        return;
      }
      setMoreError(true);
      setMoreOffline(isTmdbNetworkError(error));
    } finally {
      loadInFlightRef.current = false;
      setLoadingMore(false);
    }
  }

  function onModePress(id: Mode) {
    if (id === mode) {
      return;
    }
    setMode(id);
    setMoreError(false);
    setMoreOffline(false);
    setPeopleError(false);
    setPeopleOffline(false);
    // Title search belongs to the current kind's feed; drop it on a switch.
    setSearchQuery('');
    setSearchDraft('');
    const kind = kindForMode(id);
    if (id === 'trending') {
      void loadFeed('trending', sortId, null, null, null);
      return;
    }
    if (kind !== null) {
      // Greptile PR #79: genre ids are per-kind (TMDB movie and TV lists
      // differ), so switching films<->series must drop the stale selection
      // BEFORE loadFeed reads it (its default genreId would carry the old
      // kind's id into the new feed) and let the panel refetch for the
      // new kind (genresKindRef gate in onFilterToggle).
      // CodeRabbit PR #95: a seeded genre may exist while the genre list has
      // not loaded yet (genresKindRef is null) - clear it when its kind
      // differs so pagination and sorting use the same filter as page 1.
      if (selectedGenre !== null && selectedGenreKindRef.current !== kind) {
        setSelectedGenre(null);
        selectedGenreKindRef.current = null;
      }
      if (genresKindRef.current !== null && genresKindRef.current !== kind) {
        setGenres([]);
        setGenresStale(false);
        genresKindRef.current = null;
        // CodeRabbit PR #79: an OPEN filter panel must show the new kind's
        // genres immediately; the toggle-only fetch in onFilterToggle would
        // leave the visible panel empty until close+reopen.
        if (filterOpen && clientRef.current !== null) {
          genresKindRef.current = kind;
          requestGenres(clientRef.current, kind);
        }
      }
      const nextGenre = selectedGenreKindRef.current === kind ? selectedGenre : null;
      void loadFeed(kind, sortId, nextGenre, activeRange, null);
    } else {
      // CodeRabbit PR #79: entering People establishes its OWN phase (the
      // global error branch renders before the people states and would hide
      // already-loaded people) and invalidates pending requests from the
      // previous feed so a late media response cannot overwrite the phase.
      const gen = (genRef.current += 1);
      if (people.length > 0) {
        setPhase({ name: 'ready' });
      } else if (clientRef.current !== null) {
        // Initial people load: dedicated loading state (no rows -> no
        // FlatList footer yet), with a visible error+retry on failure.
        setPeopleLoading(true);
        peoplePagesRef.current = new Map();
        seenPeopleRef.current = new Set();
        setPeople([]);
        void loadPeople(1)
          .then(() => {
            if (gen === genRef.current) {
              setPhase({ name: 'ready' });
            }
          })
          .finally(() => setPeopleLoading(false));
      } else {
        // People need the same key; without one show the key form.
        setPhase({ name: 'noKey' });
      }
    }
  }

  function onSortOpen() {
    setFilterOpen(false);
    setSortOpen(true);
  }

  function onSortClose() {
    setSortOpen(false);
  }

  function onSortPick(next: SortId) {
    if (next === sortId || searchQuery !== '') {
      return;
    }
    setSortId(next);
    const kind = kindForMode(mode);
    if (kind !== null) {
      void loadFeed(kind, next);
    }
  }

  function requestGenres(client: TmdbClient, kind: MediaKind) {
    const req = (genreReqRef.current += 1);
    void fetchGenres(client, kind)
      .then((result) => {
        // CodeRabbit PR #79: apply only while this request still owns the
        // genre state - a films response landing after a series switch must
        // not populate the series panel with movie genre ids.
        if (genreReqRef.current !== req || genresKindRef.current !== kind) {
          return;
        }
        setGenres(result.genres);
        setGenresStale(result.stale);
      })
      .catch(() => {
        if (genreReqRef.current !== req) {
          return;
        }
        // A stale list stays marked stale so its warning remains visible and
        // the next open or reload retries; otherwise reset the marker.
        if (!genresStaleRef.current) {
          genresKindRef.current = null;
          setGenresStale(false);
        }
      });
  }

  function onFilterToggle() {
    const next = !filterOpen;
    if (next) {
      setSortOpen(false);
    }
    setFilterOpen(next);
    const kind = kindForMode(mode);
    // Greptile PR #79: fetch per kind - after a films<->series switch the
    // cached list belongs to the other kind (genresKindRef was reset in
    // onModePress), so it must be refetched for the current kind.
    // CodeRabbit PR #100: a stale list is revalidated on the next sheet open.
    if (
      next &&
      kind !== null &&
      (genresKindRef.current !== kind || genresStaleRef.current) &&
      clientRef.current !== null
    ) {
      genresKindRef.current = kind;
      requestGenres(clientRef.current, kind);
    }
  }

  // Detailed rows show genre names; fetch the matching genre list when the
  // grid enters detailed mode without waiting for the filter sheet
  // (CodeRabbit PR #95).
  useEffect(() => {
    if (!clientReady || gridMode !== 'detailed') return;
    const kind = kindForMode(mode);
    if (
      kind === null ||
      (genresKindRef.current === kind && !genresStaleRef.current) ||
      clientRef.current === null
    ) {
      return;
    }
    genresKindRef.current = kind;
    requestGenres(clientRef.current, kind);
  }, [gridMode, mode, clientReady]);

  function onFilterClose() {
    Keyboard.dismiss();
    setFilterOpen(false);
  }

  // A filter chip replaces the title search (one narrowing mode at a time).
  function onGenrePress(id: number | null) {
    const kind = kindForMode(mode);
    setSelectedGenre(id);
    selectedGenreKindRef.current = id === null ? null : kind;
    setSearchQuery('');
    setSearchDraft('');
    if (kind !== null) {
      void loadFeed(kind, sortId, id, activeRange, null);
    }
  }

  function onDecadePress(value: number | null) {
    setDecade(value);
    setYearRange(null);
    setYearDraft('');
    setSearchQuery('');
    setSearchDraft('');
    const kind = kindForMode(mode);
    if (kind !== null) {
      void loadFeed(
        kind,
        sortId,
        selectedGenre,
        value === null ? null : decadeRange(value),
        null,
      );
    }
  }

  // Owner 2026-12-29: apply the typed year / year range; valid input drops
  // the decade chip selection (one «Год» filter at a time).
  function onYearApply() {
    const range = parseYearRange(yearDraft);
    if (range === null) {
      return;
    }
    setDecade(null);
    setYearRange(range);
    setSearchQuery('');
    setSearchDraft('');
    Keyboard.dismiss();
    const kind = kindForMode(mode);
    if (kind !== null) {
      void loadFeed(kind, sortId, selectedGenre, range, null);
    }
  }

  // Owner 2026-12-29: «Найти» in the combined sheet - search by title via
  // /search/{movie|tv}; an empty query clears the search and restores the
  // discover feed. Search drops the genre/year filters.
  function onSearchApply() {
    const query = searchDraft.trim();
    setSearchQuery(query);
    setSelectedGenre(null);
    selectedGenreKindRef.current = null;
    setDecade(null);
    setYearRange(null);
    setYearDraft('');
    Keyboard.dismiss();
    const kind = kindForMode(mode);
    if (kind !== null) {
      void loadFeed(kind, sortId, null, null, query === '' ? null : query);
    } else if (mode === 'trending') {
      // «В тренде» searches mixed movie+tv via /search/multi.
      void loadFeed('trending', sortId, null, null, query === '' ? null : query);
    }
  }

  // «Сбросить» chip: drops the search, genre and year filters.
  function onClearFilters() {
    if (
      selectedGenre === null &&
      decade === null &&
      yearRange === null &&
      searchQuery === ''
    ) {
      return;
    }
    setSelectedGenre(null);
    selectedGenreKindRef.current = null;
    setDecade(null);
    setYearRange(null);
    setYearDraft('');
    setSearchQuery('');
    setSearchDraft('');
    const kind = kindForMode(mode);
    if (kind !== null) {
      void loadFeed(kind, sortId, null, null, null);
    } else if (mode === 'trending') {
      void loadFeed('trending', sortId, null, null, null);
    }
  }

  function onGridPress() {
    const idx = GRID_MODES.indexOf(gridMode);
    const next = GRID_MODES[(idx + 1) % GRID_MODES.length];
    if (next !== undefined) {
      setGridMode(next);
    }
  }

  useEffect(() => {
    let cancelled = false;
    // Owner 2026-12-29: apply «Каталог и подборки» settings before boot so the
    // very first feed load already uses the chosen page size.
    void (async () => {
      let settings = DEFAULT_CATALOG_SETTINGS;
      try {
        settings = await loadCatalogSettings();
      } catch {
        // keep defaults
      }
      if (cancelled) {
        return;
      }
      catalogSettingsRef.current = settings;
      setCatalogSettings(settings);
      try {
        const key = await resolveTmdbKey();
        if (cancelled) {
          return;
        }
        if (key === undefined) {
          setPhase({ name: 'noKey' });
        } else {
          void boot(key);
        }
      } catch {
        if (!cancelled) {
          setPhase({ name: 'error', offline: false });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Owner 2026-12-29: hardware Back closes an open catalog sheet first (this
  // handler registers later than HomeScreen's, so it gets Back before the
  // tab switch / exit logic).
  useEffect(() => {
    if (!filterOpen && !sortOpen) {
      return undefined;
    }
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (sortOpen) {
        setSortOpen(false);
      }
      if (filterOpen) {
        Keyboard.dismiss();
        setFilterOpen(false);
      }
      return true;
    });
    return () => sub.remove();
  }, [filterOpen, sortOpen]);

  async function retry() {
    try {
      const key = await resolveTmdbKey();
      if (key === undefined) {
        setPhase({ name: 'noKey' });
      } else {
        await boot(key);
      }
    } catch {
      // CodeRabbit PR #79: a rejected key read must give visible feedback
      // instead of leaving an unhandled rejection.
      setFormError('Не удалось прочитать ключ из хранилища');
      setPhase({ name: 'noKey' });
    }
  }

  async function onSaveKey() {
    if (busy) {
      return;
    }
    const trimmed = keyDraft.trim();
    if (trimmed === '') {
      setFormError('Введите ключ');
      return;
    }
    setBusy(true);
    try {
      if (trimmed.length > 1024) {
        setFormError('Ключ слишком длинный');
        return;
      }
      // Validate BEFORE persisting: a rejected key must not survive in
      // storage (boot would otherwise load it and fail again).
      try {
        const client = await createMobileTmdbClient(trimmed);
        const ok = await client.checkKey();
        if (!ok) {
          setFormError('Ключ не принят');
          return;
        }
      } catch (error) {
        void error;
        setFormError('Ключ не принят');
        return;
      }
      // CodeRabbit PR #79: a rejected save must surface a storage-specific
      // error instead of an unhandled rejection.
      let saved: boolean;
      try {
        saved = await saveTmdbKey(trimmed);
      } catch {
        setFormError('Не удалось сохранить ключ');
        return;
      }
      if (!saved) {
        setFormError('Ключ слишком длинный');
        return;
      }
      setFormError('');
      setKeyDraft('');
      await boot(trimmed);
    } finally {
      setBusy(false);
    }
  }

  const visibleItems: GridItem[] =
    mode === 'people'
      ? people.map((person) => ({ kind: 'person', person }))
      : chips.map((chip) => ({ kind: 'chip', chip }));

  // Owner cleanup 2026-12-29: any stack entry means an overlay layer is open
  // (the LAST entry is the visible one; see the layer map in render).
  const overlayOpen = backStack.entries.length > 0;

  // Owner design pass 2026-12-29: hide the Home bottom bar while an overlay is
  // open; reset on unmount (tab switch unmounts CatalogScreen).
  useEffect(() => {
    onOverlayOpenChange?.(overlayOpen);
  }, [overlayOpen, onOverlayOpenChange]);
  useEffect(() => {
    return () => onOverlayOpenChange?.(false);
  }, [onOverlayOpenChange]);

  // Owner 2026-12-29: «В тренде» = TMDB home-page style rails, each with its
  // own heading; the hero takes the first 5 chips of «Популярное сегодня»
  // (pickHeroChips, the same set HeroCarousel shows) and those are excluded
  // from its row.
  const heroChips = mode === 'trending' ? (homeRails[0]?.chips ?? []) : [];
  const heroKeys = new Set(pickHeroChips(heroChips, HERO_CHIP_COUNT).map((chip) => chip.key));
  // Owner 2026-12-29: posters per rail are capped by the catalog setting
  // «Элементов в ряду «В тренде»».
  const rowCount = catalogSettings.rowCount;
  const homeRows =
    mode === 'trending'
      ? homeRails.map((section, index) => ({
          key: section.id,
          title: section.title,
          chips: (
            index === 0
              ? section.chips.filter((chip) => !heroKeys.has(chip.key))
              : section.chips
          ).slice(0, rowCount),
        }))
      : [];

  const footer =
    loadingMore || moreError ? (
      loadingMore ? (
        <Text style={styles.footerText}>Загрузка…</Text>
      ) : (
        <View style={styles.footerBlock}>
          <Text style={styles.footerText}>
            {moreOffline ? 'Нет сети. Проверьте подключение' : 'Не удалось загрузить ещё'}
          </Text>
          <OmpButton
            label="Повторить"
            padHorizontal={24}
            onPress={() => void loadMore()}
          />
        </View>
      )
    ) : undefined;

  // Skeleton placeholder while a feed loads (shared by the phase-level
  // loading and the initial people load, Greptile PR #79).
  const skeleton = (
    <View style={styles.skeletonWrap}>
      {Array.from({ length: 6 }).map((_, i) => (
        <View key={i} style={{ width: cardWidth === 0 ? windowWidth - 32 : cardWidth }}>
          <View
            style={{
              height: posterHeight === 0 ? 165 : posterHeight,
              borderRadius: radius.md,
              backgroundColor: colors.surface,
            }}
          />
          <View style={styles.skeletonLine} />
          <View style={[styles.skeletonLine, styles.skeletonLineShort]} />
        </View>
      ))}
    </View>
  );

  async function retryHomeMissing() {
    const client = clientRef.current;
    if (client === null || homeMissing.length === 0 || homeRetrying) {
      return;
    }
    const gen = genRef.current;
    const rails = HOME_RAILS.filter((rail) => homeMissing.includes(rail.id));
    if (rails.length === 0) {
      return;
    }
    setHomeRetrying(true);
    try {
      // allowEmpty: when every retried rail fails, use the aggregate offline
      // classification instead of the first thrown rail's error (CodeRabbit
      // PR #100); the current rails stay on screen.
      const result = await fetchHomeSections(client, rails, { allowEmpty: true });
      if (gen !== genRef.current) {
        return;
      }
      // Merge reloaded rails into the current list in display order.
      const byId = new Map<HomeRailId, HomeSection>();
      for (const section of homeRails) {
        byId.set(section.id, section);
      }
      for (const section of result.sections) {
        byId.set(section.id, section);
      }
      const merged: HomeSection[] = [];
      for (const rail of HOME_RAILS) {
        const section = byId.get(rail.id);
        if (section !== undefined) {
          merged.push(section);
        }
      }
      setHomeRails(merged);
      setHomeMissing(result.missing);
      setHomeMissingOffline(result.offline);
      setStaleOffline((prev) => prev || result.stale);
    } catch (error) {
      // All retried rails failed: keep the current rails and the message.
      if (gen === genRef.current) {
        setHomeMissingOffline(isTmdbNetworkError(error));
      }
    } finally {
      if (gen === genRef.current) {
        setHomeRetrying(false);
      }
    }
  }

  function retryPeople() {
    setPeopleError(false);
    setPeopleOffline(false);
    setPeopleLoading(true);
    peoplePagesRef.current = new Map();
    seenPeopleRef.current = new Set();
    void loadPeople(1).finally(() => setPeopleLoading(false));
  }

  function posterBlock(
    url: string | null,
    width: number,
    height: number,
    radiusValue: number,
  ) {
    if (url !== null && !failedPosters.has(url)) {
      return (
        <Image
          source={{ uri: url }}
          style={{ width, height, borderRadius: radiusValue }}
          resizeMode="cover"
          onError={() =>
            setFailedPosters((prev) => {
              const next = new Set(prev);
              next.add(url);
              return next;
            })
          }
        />
      );
    }
    return (
      <View
        style={{ width, height, borderRadius: radiusValue, backgroundColor: colors.surface }}
      />
    );
  }

  function renderItem(item: GridItem) {
    const title = item.kind === 'chip' ? item.chip.title : item.person.name;
    const photo = item.kind === 'chip' ? item.chip.poster : item.person.photo;
    const meta =
      item.kind === 'chip'
        ? item.chip.rating === ''
          ? item.chip.year
          : item.chip.year + ' • ' + item.chip.rating
        : '';
    let content: ReactElement;
    if (gridMode === 'detailed') {
      // Owner 2026-12-29: line 1 «Название / год», line 2 «рейтинг / жанр»;
      // the thumbnail is as tall as the two text lines.
      const rowYear = item.kind === 'chip' ? item.chip.year : '';
      const rowRating = item.kind === 'chip' ? item.chip.rating : '';
      const rowGenres =
        item.kind === 'chip'
          ? genreNames(item.chip, genres)
              .slice(0, DETAILED_GENRES)
              .map(capitalizeFirst)
              .join(', ')
          : '';
      const rowMetaText = [
        rowRating !== '' ? `★ ${rowRating}` : '',
        rowGenres,
      ]
        .filter((part) => part !== '')
        .join(' · ');
      content = (
        <View style={[styles.rowItem, { width: windowWidth - 32 }]}>
          {showImages
            ? posterBlock(photo, DETAILED_THUMB_WIDTH, DETAILED_THUMB_HEIGHT, radius.xs)
            : null}
          <View style={styles.rowInfo}>
            <View style={styles.rowHead}>
              <Text style={styles.rowTitle} numberOfLines={1}>
                {title}
              </Text>
              {rowYear !== '' ? <Text style={styles.rowYear}>{rowYear}</Text> : null}
            </View>
            {rowMetaText !== '' ? (
              <Text style={styles.rowMeta} numberOfLines={1}>
                {rowMetaText}
              </Text>
            ) : null}
          </View>
        </View>
      );
    } else if (gridMode === 'simple') {
      content = (
        <View style={[styles.simpleRow, { width: windowWidth - 32 }]}>
          <Text style={styles.rowTitle} numberOfLines={1}>
            {title}
          </Text>
          {meta !== '' ? <Text style={styles.rowMeta}>{meta}</Text> : null}
        </View>
      );
    } else if (item.kind === 'person') {
      // People tiles keep the name under the photo (design change 2026-12-29
      // covers material posters only).
      content = (
        <View style={[styles.card, { width: cardWidth }]}>
          {showImages ? posterBlock(photo, cardWidth, posterHeight, radius.md) : null}
          <Text style={styles.cardTitle} numberOfLines={1}>
            {title}
          </Text>
        </View>
      );
    } else {
      // Owner follow-up 2026-12-29: title goes under the poster (the on-poster
      // plate was not practical); the rating badge stays at the poster's
      // top-right corner; the poster keeps rounded TOP corners only.
      // Owner 2026-12-29: the original title is removed from cards (kept only
      // for search). Title still cuts on a word boundary within TITLE_MAX_CHARS.
      const displayTitle = truncateByWords(title, TITLE_MAX_CHARS);
      const rating = item.chip.rating;
      content = (
        <View style={[styles.card, { width: cardWidth }]}>
          {showImages ? (
            <View style={[styles.posterWrap, { width: cardWidth, height: posterHeight }]}>
              {/* Poster is inset by the 1 px wrap border (owner design pass
                  2026-12-29): the image must not overflow the border box. */}
              {posterBlock(photo, cardWidth - 2, posterHeight - 2, 0)}
              {rating !== '' ? (
                <View style={styles.posterRating} pointerEvents="none">
                  <Text style={styles.posterRatingText}>★ {rating}</Text>
                </View>
              ) : null}
            </View>
          ) : null}
          {/* Owner follow-up 2026-12-29: the title block gets a subtle surface
              fill (colors.surface - slightly lighter than the page bg) aligned
              with the poster's square bottom corners. */}
          <View style={styles.cardCaption}>
            <Text style={[styles.cardTitle, styles.captionTitle]} numberOfLines={2}>
              {displayTitle}
            </Text>
            {/* Owner follow-up 2026-12-29: no reserved empty lines - the year
                renders only when it exists, right under the title. */}
            {item.chip.year !== '' ? (
              <Text style={styles.captionMeta} numberOfLines={1}>
                {item.chip.year}
              </Text>
            ) : null}
          </View>
        </View>
      );
    }
    if (item.kind === 'chip') {
      // Plan 2026-12-28: tapping a card opens the material detail window
      // (Task 5: pushChip onto the detail stack).
      // Owner change 2026-12-29: no yellow outline and no scale; press
      // feedback is a soft dim (opacity 0.7), applied to the whole tile.
      return (
        <Pressable
          onPress={() => openChip(item.chip)}
          style={({ pressed }) => (pressed ? styles.tilePressed : undefined)}
        >
          {content}
        </Pressable>
      );
    }
    // Plan 2026-12-29 (spec §1): person tiles open the person overlay
    // (catalog-stack pushPerson); same soft-dim press feedback.
    return (
      <Pressable
        onPress={() => openPerson(item.person)}
        style={({ pressed }) => (pressed ? styles.tilePressed : undefined)}
      >
        {content}
      </Pressable>
    );
  }

  const filtersActive =
    selectedGenre !== null || decade !== null || yearRange !== null || searchQuery !== '';
  const yearDraftRange = parseYearRange(yearDraft);
  const sortActive = sortId !== 'popularity';
  pinchAllowedRef.current = !overlayOpen && mode !== 'trending' && !filterOpen && !sortOpen;
  const overlayClient = clientRef.current;

  return (
    <View style={styles.container} {...panHandlers}>
      {/* Owner 2026-12-25 (rev 2): control row in the old title spot -
          modes, search (no-op until variant chosen), sort cycle, genre
          filter, grid layout cycle.
          Redesign Task 3 Step 1: ModeSegments (Task 2) replaces the mode
          tabs - same MODES ids/labels, people/search unchanged. Its
          onPress is (id: string) => void; ids come from MODES only, so the
          cast back to Mode is safe. */}
      <View style={styles.topRow}>
        <View style={styles.topModes}>
          <ModeSegments modes={MODES} active={mode} onPress={(id) => onModePress(id as Mode)} />
        </View>
        {/* Icons in the modes row: sort + «Поиск и фильтры» for films/series,
            search for «В тренде» (owner 2026-12-29), grid everywhere except
            trending. */}
        <View style={styles.topIcons}>
          {mode === 'films' || mode === 'series' ? (
            <>
              {/* Title search ignores sort, so the sort control is hidden
                  while a search query is active (CodeRabbit PR #95). */}
              {searchQuery === '' ? (
                <Pressable
                  style={[styles.topIcon, sortOpen || sortActive ? styles.topIconActive : null]}
                  onPress={onSortOpen}
                  accessibilityRole="button"
                  accessibilityLabel={`Сортировка: ${SORT_LABELS[sortId]}`}
                  accessibilityState={{ selected: sortOpen || sortActive }}
                >
                  <SortGlyph color={sortOpen || sortActive ? colors.onAccent : colors.muted} />
                </Pressable>
              ) : null}
              <Pressable
                style={[
                  styles.topIcon,
                  filterOpen || filtersActive ? styles.topIconActive : null,
                ]}
                onPress={onFilterToggle}
                accessibilityRole="button"
                accessibilityLabel="Поиск и фильтры"
                accessibilityState={{ selected: filterOpen || filtersActive }}
              >
                <FilterGlyph
                  color={filterOpen || filtersActive ? colors.onAccent : colors.muted}
                />
              </Pressable>
            </>
          ) : null}
          {mode === 'trending' ? (
            <Pressable
              style={[styles.topIcon, filterOpen || filtersActive ? styles.topIconActive : null]}
              onPress={onFilterToggle}
              accessibilityRole="button"
              accessibilityLabel="Поиск"
              accessibilityState={{ selected: filterOpen || filtersActive }}
            >
              <SearchGlyph color={filterOpen || filtersActive ? colors.onAccent : colors.muted} />
            </Pressable>
          ) : null}
          {mode !== 'trending' ? (
            <Pressable
              style={styles.topIcon}
              onPress={onGridPress}
              accessibilityRole="button"
              accessibilityLabel={`Сетка: ${GRID_LABELS[gridMode]}`}
            >
              <GridGlyph mode={gridMode} />
            </Pressable>
          ) : null}
        </View>
      </View>
      <OfflineNotice
        visible={
          mode === 'people'
            ? peopleStale
            : staleOffline ||
              (phase.name === 'ready' && kindForMode(mode) !== null && genresStale)
        }
      />
      {/* Reset chip gets its own row only while a filter is selected. */}
      {filtersActive ? (
        <View style={styles.filterRow}>
          <Pressable
            style={[styles.filterChip, styles.resetChip]}
            onPress={onClearFilters}
            accessibilityRole="button"
            accessibilityLabel="Сбросить фильтры"
          >
            <Text style={[styles.filterText, styles.resetText]}>Сбросить</Text>
          </Pressable>
        </View>
      ) : null}


      {phase.name === 'noKey' ? (
        // Mobile UI audit FIX-10: scrollable + keyboard-avoiding wrapper so
        // «Сохранить» stays reachable when the soft keyboard is open on
        // Android edge-to-edge (padding behavior); content itself unchanged.
        <KeyboardAvoidingView behavior="padding" style={styles.keyboardWrap}>
          <ScrollView
            contentContainerStyle={styles.noKeyBlock}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          >
            <Text style={styles.noKeyTitle}>Нет ключа TMDB</Text>
            <Text style={styles.noKeyHint}>
              Бесплатный ключ: themoviedb.org → Settings → API
            </Text>
            <OmpButton
              label="Зарегистрироваться и получить ключ"
              padHorizontal={8}
              onPress={() => {
                Linking.openURL(TMDB_SIGNUP_URL).catch(() => undefined);
              }}
            />
            <OmpInput
              placeholder="API key"
              value={keyDraft}
              onChangeText={(text) => {
                setKeyDraft(text);
                if (formError !== '') {
                  setFormError('');
                }
              }}
            />
            <OmpButton label="Сохранить" onPress={() => void onSaveKey()} />
            {formError !== '' ? <Text style={styles.formError}>{formError}</Text> : null}
            <Text style={styles.attribution}>{TMDB_ATTRIBUTION}</Text>
          </ScrollView>
        </KeyboardAvoidingView>
      ) : phase.name === 'error' ? (
        <View style={styles.centerBlock}>
          <Text style={styles.noKeyHint}>
            {phase.offline ? 'Нет сети. Проверьте подключение' : 'Не удалось загрузить каталог'}
          </Text>
          <OmpButton
            label="Повторить"
            padHorizontal={24}
            onPress={() => void retry()}
          />
          {/* Greptile PR #79: retry alone cannot recover from a rejected
              key - offer the key form so the user can fix the credential. */}
          <OmpButton
            label="Изменить ключ"
            padHorizontal={24}
            onPress={() => setPhase({ name: 'noKey' })}
          />
        </View>
      ) : phase.name === 'loading' ? (
        skeleton
      ) : mode === 'people' && peopleLoading ? (
        // Initial people load: skeleton instead of an empty grid (no rows
        // yet means no FlatList footer either).
        skeleton
      ) : mode === 'people' && peopleError ? (
        <View style={styles.centerBlock}>
          <Text style={styles.noKeyHint}>
            {peopleOffline ? 'Нет сети. Проверьте подключение' : 'Не удалось загрузить людей'}
          </Text>
          <OmpButton label="Повторить" padHorizontal={24} onPress={retryPeople} />
        </View>
      ) : mode === 'trending' && searchQuery === '' && homeRails.length > 0 ? (
        // Owner 2026-12-29: TMDB home-page style rails - hero (first 5 chips of
        // «Популярное сегодня») plus named rows («Сейчас в кино», «Сейчас на
        // ТВ», «Сегодня в эфире», «Популярные сериалы»), each scrolling by
        // finger. A trending search shows its results in the poster grid
        // below (searchQuery !== '').
        <FlatList
          data={homeRows}
          keyExtractor={(row) => row.key}
          showsVerticalScrollIndicator={false}
          contentContainerStyle={styles.trendingContent}
          ListHeaderComponent={
            <>
              <HeroCarousel chips={heroChips} onPress={openChip} />
              {homeMissing.length > 0 ? (
                <View style={styles.homePartial}>
                  <Text style={styles.footerText}>
                    {homeMissingOffline
                      ? 'Нет сети. Проверьте подключение'
                      : 'Не удалось загрузить все ленты'}
                  </Text>
                  <OmpButton
                    label="Повторить"
                    padHorizontal={24}
                    loading={homeRetrying}
                    disabled={homeRetrying}
                    onPress={() => void retryHomeMissing()}
                  />
                </View>
              ) : null}
            </>
          }
          renderItem={({ item: row }) => (
            <View style={styles.rowWrap}>
              <Text style={styles.rowLabel}>{row.title}</Text>
              <ScrollView
                horizontal
                style={styles.rowScroll}
                showsHorizontalScrollIndicator={false}
                // Fix round 1 (CRITICAL): tiles had zero gap, so tile i
                // started at 52*i while snap targets were 60*k - every snap
                // landed off. Gap makes the layout match ROW_SNAP_STEP (52+8).
                contentContainerStyle={{ gap: GRID_GAP }}
                snapToInterval={ROW_SNAP_STEP}
                snapToAlignment="start"
                decelerationRate="fast"
              >
                {row.chips.map((chip) => (
                  <Pressable
                    key={chip.key}
                    onPress={() => openChip(chip)}
                    // CodeRabbit PR #93 C5: poster-only tiles carry no text
                    // (Image or empty fallback View) - name them for a11y.
                    accessibilityLabel={chip.title}
                    // Owner change 2026-12-29: no outline, no scale - soft-dim
                    // press feedback (outer tile stays 52×76).
                    style={({ pressed }) => (pressed ? styles.tilePressed : undefined)}
                  >
                    {posterBlock(chip.poster, ROW_TILE_WIDTH, ROW_TILE_HEIGHT, radius.md)}
                  </Pressable>
                ))}
              </ScrollView>
            </View>
          )}
        />
      ) : visibleItems.length === 0 ? (
        <View style={styles.centerBlock}>
          {footer !== undefined ? (
            footer
          ) : (
            <Text style={styles.noKeyHint}>Пока нет данных</Text>
          )}
        </View>
      ) : (
        <Animated.View
          style={[
            styles.gridWrap,
            { opacity: gridFade, transform: [{ scale: gridScale }] },
          ]}
        >
          <FlatList
            // FlatList invariant: numColumns change requires a fresh instance.
            key={gridMode}
            data={visibleItems}
            keyExtractor={(item) =>
              item.kind === 'chip' ? item.chip.key : item.person.key
            }
            numColumns={columns}
            contentContainerStyle={[
              styles.grid,
              columns === 1 ? styles.gridStack : styles.gridCols,
              { paddingBottom: 76 },
            ]}
            columnWrapperStyle={columns > 1 ? styles.gridRow : undefined}
            showsVerticalScrollIndicator={false}
            onEndReached={() => void loadMore()}
            onEndReachedThreshold={0.6}
            ListFooterComponent={footer}
            renderItem={({ item }) => renderItem(item)}
          />
        </Animated.View>
      )}

      {/* The detail window covers the catalog while open. The stack
          (catalog-stack.ts) holds the layers; the LAST entry is visible and
          takes input, the layers under it stay mounted and show through while
          the top card slides (swipe right / «Назад»), so the previous screen
          stays visible during the transition. */}
      {overlayClient !== null ? (
        <CatalogOverlayStack
          entries={backStack.entries}
          client={overlayClient}
          deps={detailDeps}
          topInset={overlayTopInset}
          onClose={closeOverlayEntry}
          onOpenChip={openChip}
          onOpenPerson={openPerson}
          onOpenCollection={openCollection}
          onSelectGenre={selectGenreFromDetail}
        />
      ) : null}
      {filterOpen ? (
        <View style={styles.sheetOverlay}>
          <Pressable
            style={styles.sheetScrim}
            onPress={onFilterClose}
            accessibilityRole="button"
            accessibilityLabel="Закрыть фильтры"
          />
          <KeyboardAvoidingView
            style={styles.sheetZone}
            pointerEvents="box-none"
            behavior="padding"
          >
            <View style={styles.sheet}>
              <View style={styles.sheetGrab} />
              <View style={styles.sheetHeader}>
                <Text style={styles.sheetTitle}>
                  {mode === 'trending' ? 'Поиск' : 'Поиск и фильтры'}
                </Text>
                <Pressable
                  onPress={onFilterClose}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel="Закрыть"
                >
                  <Text style={styles.sheetClose}>×</Text>
                </Pressable>
              </View>
              <ScrollView
                style={styles.sheetBody}
                contentContainerStyle={styles.sheetBodyContent}
                showsVerticalScrollIndicator={false}
                keyboardShouldPersistTaps="handled"
              >
                {/* Owner 2026-12-29: search and filters share one sheet. */}
                <Text style={styles.sheetLabel}>Поиск</Text>
                <View style={styles.yearRow}>
                  <TextInput
                    style={styles.yearInput}
                    value={searchDraft}
                    onChangeText={setSearchDraft}
                    placeholder="Название"
                    placeholderTextColor={colors.muted}
                    autoCapitalize="none"
                    autoCorrect={false}
                    returnKeyType="search"
                    onSubmitEditing={onSearchApply}
                    accessibilityLabel="Поиск по названию"
                  />
                  <Pressable
                    style={styles.yearApply}
                    onPress={onSearchApply}
                    accessibilityRole="button"
                    accessibilityLabel="Найти"
                  >
                    <Text style={styles.yearApplyText}>Найти</Text>
                  </Pressable>
                </View>
                {/* Genre/year filters exist only for films/series (discover
                    feeds); «В тренде» has search only. */}
                {mode !== 'trending' ? (
                  <>
                <Text style={styles.sheetLabel}>Жанр</Text>
                {/* The sheet covers the catalog notice, so show the stale-genres
                    notice here. */}
                <OfflineNotice visible={genresStale} compact />
                <View style={styles.sheetChips}>
                  <SheetChip
                    label="Все"
                    active={selectedGenre === null}
                    onPress={() => onGenrePress(null)}
                  />
                  {genres.map((g) => (
                    <SheetChip
                      key={g.id}
                      label={capitalizeFirst(g.name)}
                      active={selectedGenre === g.id}
                      onPress={() => onGenrePress(g.id)}
                    />
                  ))}
                </View>
                {/* «Год» decades - same filter family as themoviedb.org/movie, /tv. */}
                <Text style={styles.sheetLabel}>Год</Text>
                <View style={styles.sheetChips}>
                  <SheetChip
                    label="Все годы"
                    active={decade === null && yearRange === null}
                    onPress={() => onDecadePress(null)}
                  />
                  {DECADES.map((d) => (
                    <SheetChip
                      key={d}
                      label={`${d}-е`}
                      active={yearRange === null && decade === d}
                      onPress={() => onDecadePress(d)}
                    />
                  ))}
                </View>
                {/* Owner 2026-12-29: a single year or a year range typed by hand. */}
                <View style={styles.yearRow}>
                  <TextInput
                    style={styles.yearInput}
                    value={yearDraft}
                    onChangeText={setYearDraft}
                    placeholder="Год: 1999 или 1995-2000"
                    placeholderTextColor={colors.muted}
                    keyboardType="numbers-and-punctuation"
                    maxLength={11}
                    returnKeyType="done"
                    onSubmitEditing={onYearApply}
                    accessibilityLabel="Год или диапазон годов"
                  />
                  <Pressable
                    style={[
                      styles.yearApply,
                      yearDraftRange === null ? styles.yearApplyDisabled : null,
                    ]}
                    onPress={onYearApply}
                    disabled={yearDraftRange === null}
                    accessibilityRole="button"
                    accessibilityLabel="Применить год"
                    accessibilityState={{ disabled: yearDraftRange === null }}
                  >
                    <Text style={styles.yearApplyText}>Применить</Text>
                  </Pressable>
                </View>
                {yearDraft !== '' && yearDraftRange === null ? (
                  <Text style={styles.yearError}>
                    Введите год (1999) или диапазон (1995-2000)
                  </Text>
                ) : null}
                  </>
                ) : null}
              </ScrollView>
              <View style={styles.sheetFooter}>
                <Pressable
                  style={[
                    styles.sheetBtn,
                    styles.sheetBtnReset,
                    !filtersActive ? styles.sheetBtnDisabled : null,
                  ]}
                  onPress={onClearFilters}
                  disabled={!filtersActive}
                  accessibilityRole="button"
                  accessibilityLabel="Сбросить фильтры"
                  accessibilityState={{ disabled: !filtersActive }}
                >
                  <Text style={[styles.sheetBtnText, styles.sheetBtnTextDanger]}>Сбросить</Text>
                </Pressable>
                <Pressable
                  style={[styles.sheetBtn, styles.sheetBtnPrimary]}
                  onPress={onFilterClose}
                  accessibilityRole="button"
                >
                  <Text style={[styles.sheetBtnText, styles.sheetBtnTextPrimary]}>Готово</Text>
                </Pressable>
              </View>
            </View>
          </KeyboardAvoidingView>
        </View>
      ) : null}
      {sortOpen && (mode === 'films' || mode === 'series') ? (
        <View style={styles.sheetOverlay}>
          <Pressable
            style={styles.sheetScrim}
            onPress={onSortClose}
            accessibilityRole="button"
            accessibilityLabel="Закрыть сортировку"
          />
          <View style={styles.sheetZone} pointerEvents="box-none">
            <View style={styles.sheet}>
              <View style={styles.sheetGrab} />
              <View style={styles.sheetHeader}>
                <Text style={styles.sheetTitle}>Сортировка</Text>
                <Pressable
                  onPress={onSortClose}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel="Закрыть"
                >
                  <Text style={styles.sheetClose}>×</Text>
                </Pressable>
              </View>
              <View style={styles.sheetBodyContent}>
                <View style={styles.sheetChips}>
                  {SORT_ORDER.map((s) => (
                    <SheetChip
                      key={s}
                      label={`По ${SORT_LABELS[s]}`}
                      active={sortId === s}
                      onPress={() => onSortPick(s)}
                    />
                  ))}
                </View>
              </View>
              <View style={styles.sheetFooter}>
                <Pressable
                  style={[styles.sheetBtn, styles.sheetBtnPrimary]}
                  onPress={onSortClose}
                  accessibilityRole="button"
                >
                  <Text style={[styles.sheetBtnText, styles.sheetBtnTextPrimary]}>Готово</Text>
                </Pressable>
              </View>
            </View>
          </View>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  // Modes row with the sort/filter icons at the right.
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  topModes: {
    flex: 1,
  },
  topIcons: {
    flexDirection: 'row',
    gap: 4,
    marginRight: 16,
  },
  topIcon: {
    width: 26,
    height: 26,
    borderRadius: radius.sm,
    backgroundColor: colors.surface,
    alignItems: 'center',
    justifyContent: 'center',
  },
  topIconActive: {
    backgroundColor: colors.accent,
  },
  // Sort glyph: two arrows (up + down), pure Views.
  sortGlyph: {
    width: 16,
    height: 16,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 3,
  },
  sortCol: {
    alignItems: 'center',
  },
  sortUp: {
    width: 0,
    height: 0,
    borderLeftWidth: 3.5,
    borderRightWidth: 3.5,
    borderBottomWidth: 5,
    borderLeftColor: 'transparent',
    borderRightColor: 'transparent',
  },
  sortDown: {
    width: 0,
    height: 0,
    borderLeftWidth: 3.5,
    borderRightWidth: 3.5,
    borderTopWidth: 5,
    borderLeftColor: 'transparent',
    borderRightColor: 'transparent',
  },
  sortShaft: {
    width: 2,
    height: 7,
    borderRadius: 1,
  },
  // Filter glyph: funnel bars (wide -> narrow).
  filterGlyph: {
    width: 16,
    height: 16,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 3,
  },
  filterBarWide: {
    width: 16,
    height: 2,
    borderRadius: 1,
  },
  filterBarMid: {
    width: 11,
    height: 2,
    borderRadius: 1,
  },
  filterBarShort: {
    width: 6,
    height: 2,
    borderRadius: 1,
  },
  // Search glyph (trending top icon): ring + rotated handle.
  searchGlyph: {
    width: 16,
    height: 16,
  },
  searchLens: {
    position: 'absolute',
    left: 1,
    top: 1,
    width: 10,
    height: 10,
    borderRadius: 5,
    borderWidth: 1.5,
  },
  searchHandle: {
    position: 'absolute',
    right: 2,
    bottom: 1,
    width: 2,
    height: 6,
    borderRadius: 1,
    transform: [{ rotate: '-45deg' }],
  },
  filterRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginHorizontal: 16,
    marginTop: 10,
    marginBottom: 10,
  },
  // Owner fix 2026-12-29: chip labels sit vertically centred (flex centring;
  // the Text itself drops Android font padding via filterText).
  filterChip: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: radius.sm,
    backgroundColor: colors.surface,
    alignItems: 'center',
    justifyContent: 'center',
  },
  // «Сбросить» chip: danger text + 1 px danger border; padding 5 keeps the
  // total height at 26 dp with the border.
  resetChip: {
    borderWidth: 1,
    borderColor: colors.danger,
    paddingVertical: 5,
  },
  resetText: {
    color: colors.danger,
  },
  // Grid-mode glyph (owner fix 2026-12-29): icon instead of «Сетка: N» text,
  // so sort + filters + grid stay in one row.
  glyphBox: {
    width: 16,
    height: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  glyphRowGap: {
    flexDirection: 'row',
    gap: 2,
  },
  glyphCol: {
    width: 6.5,
    height: 14,
    borderRadius: 1.5,
    backgroundColor: colors.muted,
  },
  glyphColNarrow: {
    width: 3.6,
    height: 14,
    borderRadius: 1.2,
    backgroundColor: colors.muted,
  },
  glyphRows: {
    width: 16,
    height: 14,
    justifyContent: 'space-between',
  },
  glyphRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    height: 3,
  },
  glyphThumb: {
    width: 5,
    height: 3,
    borderRadius: 1,
    backgroundColor: colors.muted,
  },
  glyphRowLine: {
    flex: 1,
    height: 2,
    borderRadius: 1,
    backgroundColor: colors.muted,
  },
  glyphFullLine: {
    width: 16,
    height: 2,
    borderRadius: 1,
    backgroundColor: colors.muted,
  },
  filterChipActive: {
    backgroundColor: colors.accent,
  },
  filterText: {
    color: colors.muted,
    fontSize: fontSize.sm,
    lineHeight: 14,
    includeFontPadding: false,
    textAlignVertical: 'center',
    fontWeight: fontWeight.medium,
  },
  filterTextActive: {
    color: colors.onAccent,
  },
  // Filter bottom sheet (matches the WatchSheet pattern: scrim + panel above
  // the Home tab bar).
  sheetOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: colors.overlay,
  },
  sheetScrim: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
  },
  sheetZone: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 64,
    justifyContent: 'flex-end',
    pointerEvents: 'box-none',
  },
  sheet: {
    backgroundColor: colors.surface,
    borderTopLeftRadius: radius.lg,
    borderTopRightRadius: radius.lg,
    paddingTop: 8,
    maxHeight: '100%',
  },
  sheetGrab: {
    alignSelf: 'center',
    width: 40,
    height: 4,
    borderRadius: radius.pill,
    backgroundColor: colors.muted,
    marginBottom: 8,
  },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingBottom: 8,
  },
  sheetTitle: {
    color: colors.text,
    fontSize: fontSize.xl,
    fontWeight: fontWeight.semibold,
  },
  sheetClose: {
    color: colors.muted,
    fontSize: fontSize.xxl,
    paddingHorizontal: 4,
  },
  sheetBody: {
    flexGrow: 0,
    flexShrink: 1,
  },
  sheetBodyContent: {
    paddingHorizontal: 16,
    paddingBottom: 12,
    gap: 8,
  },
  sheetLabel: {
    color: colors.muted,
    fontSize: fontSize.sm,
    fontWeight: fontWeight.medium,
    marginTop: 4,
  },
  sheetChips: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  sheetChip: {
    backgroundColor: colors.bg,
  },
  // Input rows in the «Поиск и фильтры» sheet: «Поиск» and «Год» (owner
  // 2026-12-29) share these styles.
  yearRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  yearInput: {
    flex: 1,
    height: 36,
    borderRadius: radius.xs,
    backgroundColor: colors.bg,
    paddingHorizontal: 10,
    paddingVertical: 0,
    color: colors.text,
    fontSize: fontSize.sm,
    includeFontPadding: false,
  },
  yearApply: {
    height: 36,
    paddingHorizontal: 12,
    borderRadius: radius.sm,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  yearApplyDisabled: {
    opacity: 0.45,
  },
  yearApplyText: {
    color: colors.onAccent,
    fontSize: fontSize.sm,
    fontWeight: fontWeight.semibold,
  },
  yearError: {
    color: colors.danger,
    fontSize: fontSize.xs,
    fontWeight: fontWeight.regular,
  },
  sheetFooter: {
    flexDirection: 'row',
    gap: 8,
    paddingHorizontal: 16,
    paddingTop: 4,
    paddingBottom: 12,
  },
  sheetBtn: {
    flex: 1,
    height: 40,
    borderRadius: radius.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sheetBtnReset: {
    backgroundColor: colors.bg,
    borderWidth: 1,
    borderColor: colors.danger,
  },
  sheetBtnDisabled: {
    opacity: 0.45,
  },
  sheetBtnPrimary: {
    backgroundColor: colors.accent,
  },
  sheetBtnText: {
    fontSize: fontSize.base,
    fontWeight: fontWeight.semibold,
  },
  sheetBtnTextDanger: {
    color: colors.danger,
  },
  sheetBtnTextPrimary: {
    color: colors.onAccent,
  },
  noKeyBlock: {
    marginHorizontal: 16,
    gap: 12,
  },
  // Mobile UI audit FIX-10: flex wrapper so the scrollable key form fills the
  // screen inside the keyboard-avoiding view.
  keyboardWrap: {
    flex: 1,
  },
  noKeyTitle: {
    color: colors.text,
    fontSize: fontSize.xl,
    fontWeight: fontWeight.semibold,
  },
  noKeyHint: {
    color: colors.muted,
    fontSize: fontSize.base,
    fontWeight: fontWeight.regular,
  },
  formError: {
    color: colors.accent,
    fontSize: fontSize.sm,
    fontWeight: fontWeight.medium,
  },
  attribution: {
    color: colors.muted,
    fontSize: fontSize.xs,
    fontWeight: fontWeight.regular,
    marginTop: 4,
  },
  centerBlock: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
    paddingHorizontal: 16,
  },
  // Zoom-animation wrapper around the grid FlatList.
  gridWrap: {
    flex: 1,
  },
  grid: {
    paddingHorizontal: 16,
    // Design pass 2026-12-29: breathing space under the modes/top row.
    paddingTop: 8,
    gap: 8,
  },
  // numColumns rows are laid out by columnWrapperStyle; the container itself
  // must stay vertical (flexDirection: row here broke multi-column layout).
  gridStack: {
    flexDirection: 'column',
  },
  gridCols: {},
  gridRow: {
    flexDirection: 'row',
    gap: 8,
  },
  card: {
    width: 0, // overridden inline per grid mode
  },
  cardTitle: {
    color: colors.text,
    fontSize: fontSize.md,
    fontWeight: fontWeight.semibold,
    marginTop: 6,
  },
  captionTitle: {
    marginTop: 0,
    lineHeight: 15,
  },
  // Owner change 2026-12-29: soft-dim press feedback replaces the outline
  // and scale. Poster: rounded top corners only (bottom corners square);
  // title sits under the poster, rating badge top-right.
  tilePressed: {
    opacity: 0.7,
  },
  // Design review 2026-12-29, item 7: 1px surface border separates dark
  // posters (e.g. Tagesschau) from the page background.
  posterWrap: {
    borderTopLeftRadius: radius.md,
    borderTopRightRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.surface,
    overflow: 'hidden',
  },
  // Owner follow-up 2026-12-29: no reserved empty caption lines - the old
  // minHeight placeholders left an empty line before the year.
  cardCaption: {
    backgroundColor: colors.surface,
    borderBottomLeftRadius: radius.md,
    borderBottomRightRadius: radius.md,
    paddingHorizontal: 6,
    paddingVertical: 6,
    gap: 2,
  },
  captionMeta: {
    color: colors.muted,
    fontSize: fontSize.sm,
    lineHeight: 13,
    fontWeight: fontWeight.regular,
  },
  // Design pass 2026-12-29: 4 px corners like the control buttons; 1 px bg
  // outline keeps the yellow badge readable on yellow posters.
  posterRating: {
    position: 'absolute',
    top: 6,
    right: 6,
    backgroundColor: colors.accent,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: colors.bg,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  posterRatingText: {
    color: colors.onAccent,
    fontSize: fontSize.xs,
    fontWeight: fontWeight.semibold,
  },
  rowItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 6,
    borderBottomWidth: 1,
    borderBottomColor: colors.surface,
    // FIX-15: width applied inline per render (windowWidth - 32), was a
    // module-load WINDOW_WIDTH constant.
  },
  rowInfo: {
    flex: 1,
    gap: 2,
    justifyContent: 'center',
  },
  rowHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  rowTitle: {
    flex: 1,
    color: colors.text,
    fontSize: fontSize.lg,
    fontWeight: fontWeight.semibold,
  },
  rowYear: {
    color: colors.muted,
    fontSize: fontSize.sm,
    fontWeight: fontWeight.regular,
  },
  rowMeta: {
    color: colors.muted,
    fontSize: fontSize.sm,
    fontWeight: fontWeight.regular,
  },
  simpleRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    // FIX-15: width applied inline per render (windowWidth - 32), was a
    // module-load WINDOW_WIDTH constant.
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderBottomColor: colors.surface,
  },
  // Redesign Task 3: trending hero + rows layout.
  trendingContent: {
    // Owner fix 2026-12-29: 8 dp gap between the modes row and the hero.
    paddingTop: 8,
    paddingBottom: 76,
    gap: 12,
  },
  rowWrap: {
    paddingHorizontal: 16,
  },
  rowScroll: {
    flexGrow: 0,
  },
  // Senior follow-up: first-row section label - small muted heading
  // (tokens-only, catalog-screen muted-text convention).
  rowLabel: {
    color: colors.muted,
    fontSize: fontSize.md,
    fontWeight: fontWeight.semibold,
    marginBottom: 6,
  },
  // Owner change 2026-12-29: the yellow (accent) press outline styles were
  // removed; press feedback is the soft-dim tilePressed style.
  skeletonWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    paddingHorizontal: 16,
  },
  skeletonLine: {
    height: 10,
    borderRadius: radius.sm,
    backgroundColor: colors.surface,
    marginTop: 6,
  },
  skeletonLineShort: {
    width: '60%',
    marginTop: 4,
  },
  footerText: {
    color: colors.muted,
    fontSize: fontSize.sm,
    fontWeight: fontWeight.regular,
    textAlign: 'center',
    marginVertical: 8,
  },
  footerBlock: {
    alignItems: 'center',
    gap: 8,
    marginVertical: 8,
  },
  homePartial: {
    alignItems: 'center',
    gap: 8,
    marginVertical: 8,
    paddingHorizontal: 16,
  },
  // Owner 2026-12-29: без фона - при свайпе карточки вправо под ней видна сетка.
});