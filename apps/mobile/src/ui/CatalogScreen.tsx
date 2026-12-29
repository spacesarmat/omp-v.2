/**
 * Catalog screen — TMDB feed for the «Каталог» bottom-bar tab (spec
 * docs/superpowers/specs/2026-12-25-mobile-catalog-tmdb-design.md, option A:
 * owner-entered device key). Reuses apps/client tmdb core via
 * createMobileTmdbClient; paged discover feed with infinite scroll (owner
 * 2026-12-25; core untouched — data/tmdb-{trending,discover,people}.ts).
 * Owner 2026-12-25 (rev 2): the old title spot carries the control row —
 * modes Фильмы/Сериалы/Люди, Поиск (variant pending owner choice, no-op),
 * sorting cycle, genre filter panel, and four grid layouts (owner grid task:
 * 2 per row / 3 per row / detailed list / simple list). States per owner
 * decision 2026-12-25: no-key form WITHOUT skeleton grid; skeleton only while
 * a key exists and data loads; error offers retry; empty when the feed
 * returns nothing.
 * Plan 2026-12-29 (Task 5): people tiles open PersonDetailScreen (spec §1);
 * the detail overlay is a chip stack (catalog-stack helper) — «Похожее» and
 * «Известно по» taps push, close pops one level (stack top first, person
 * last).
 */
import { useEffect, useRef, useState, type ReactElement } from 'react';
import {
  Dimensions,
  FlatList,
  Image,
  KeyboardAvoidingView,
  Linking,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { colors, fontSize, fontWeight, radius } from './tokens';
import { OmpButton, OmpInput } from './components';
import { createMobileTmdbClient } from '../data/tmdb-client';
import { resolveTmdbKey, saveTmdbKey } from '../data/tmdb-key';
import { fetchPeoplePage } from '../data/tmdb-people';
import type { PersonCard } from '../data/tmdb-people';
import { fetchTrendingPage } from '../data/tmdb-trending';
import {
  fetchDiscoverPage,
  fetchGenres,
  SORT_LABELS,
  SORT_ORDER,
} from '../data/tmdb-discover';
import type { GenreOption, SortId } from '../data/tmdb-discover';
import type { Chip, MediaKind } from '../../../client/src/tmdb/catalog';
import type { TmdbClient } from '../../../client/src/tmdb/client';
import { CatalogDetailScreen, type DetailDeps } from './CatalogDetailScreen';
import { PersonDetailScreen } from './PersonDetailScreen';
import { ModeSegments } from './ModeSegments';
import { HeroCarousel } from './HeroCarousel';
import { buildRows, pickHeroChips } from './catalog-hero';
import { nextBackStack, type BackStackState } from './catalog-stack';

type Phase =
  | { name: 'boot' }
  | { name: 'noKey' }
  | { name: 'loading' }
  | { name: 'ready' }
  | { name: 'empty' }
  | { name: 'error' };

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
// Mobile UI audit FIX-15: the window width is read per render inside the
// component below — a module-load Dimensions constant goes stale on window
// resize. No subscription added (phone grids never resize; the read simply
// follows any orientation/size change).

// Redesign Task 3 (brief 2026-12-28): trending layout = hero + rows of
// ROW_SIZE chips (buildRows, Task 1). Row tiles are the spec's 52×76
// posters; the snap step is tile + gap. Focus style (Step 3): accent ring
// + scale 1.05 while pressed.
// Hero chip count — mirrors HeroCarousel's internal cap (pickHeroChips caps
// at 5 too); used to dedupe the hero chips out of the rows.
const HERO_CHIP_COUNT = 5;
const ROW_SIZE = 8;
const ROW_TILE_WIDTH = 52;
const ROW_TILE_HEIGHT = 76;
const ROW_SNAP_STEP = ROW_TILE_WIDTH + GRID_GAP;
const FOCUS_SCALE = 1.05;

type GridItem = { kind: 'chip'; chip: Chip } | { kind: 'person'; person: PersonCard };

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
}

export function CatalogScreen({ detailDeps }: CatalogProps) {
  const [phase, setPhase] = useState<Phase>({ name: 'boot' });
  // Plan 2026-12-29 (Task 5, spec «Approaches» stack): the open overlay is a
  // chip stack + the person behind it; every transition goes through the
  // catalog-stack helper (empty stack + null person = closed).
  const [backStack, setBackStack] = useState<BackStackState>({ stack: [], person: null });
  const [mode, setMode] = useState<Mode>('trending');
  const [gridMode, setGridMode] = useState<GridMode>('cols3');
  const [sortId, setSortId] = useState<SortId>('popularity');
  const [filterOpen, setFilterOpen] = useState(false);
  const [genres, setGenres] = useState<GenreOption[]>([]);
  const [selectedGenre, setSelectedGenre] = useState<number | null>(null);
  const [decade, setDecade] = useState<number | null>(null);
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
  // Genre list is per-kind (TMDB movie and TV genre ids differ); the ref
  // tracks which kind `genres` was fetched for so a kind switch refetches.
  const genresKindRef = useRef<MediaKind | null>(null);
  const clientRef = useRef<TmdbClient | null>(null);
  const seenRef = useRef<Set<string>>(new Set());
  const seenPeopleRef = useRef<Set<string>>(new Set());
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
  const thumbWidth = 110;
  const thumbHeight = 165;

  function appendChips(incoming: Chip[]) {
    const fresh = incoming.filter((chip) => !seenRef.current.has(chip.key));
    for (const chip of fresh) {
      seenRef.current.add(chip.key);
    }
    if (fresh.length > 0) {
      setChips((prev) => prev.concat(fresh));
    }
  }

  function appendPeople(incoming: PersonCard[]) {
    const fresh = incoming.filter((p) => !seenPeopleRef.current.has(p.key));
    for (const p of fresh) {
      seenPeopleRef.current.add(p.key);
    }
    if (fresh.length > 0) {
      setPeople((prev) => prev.concat(fresh));
    }
  }

  /** Plan 2026-12-29 (Task 5): overlay transitions — chip tiles/hero/«Похожее»
   * and «Известно по» push (consecutive dedupe inside the helper), person
   * tiles replace the person behind the stack, close pops one level (stack
   * top first, person last — catalog-stack helper owns the order). */
  function openChip(chip: Chip) {
    setBackStack((prev) => nextBackStack(prev, 'pushChip', chip));
  }

  function openPerson(person: PersonCard) {
    setBackStack((prev) => nextBackStack(prev, 'pushPerson', person));
  }

  function popOverlay() {
    setBackStack((prev) => nextBackStack(prev, 'pop'));
  }

  async function loadFeed(
    kind: MediaKind | 'trending',
    sort: SortId = sortId,
    genreId: number | null = selectedGenre,
    decadeId: number | null = decade,
  ) {
    const client = clientRef.current;
    if (client === null) {
      return;
    }
    // This call opens a new feed generation: everything older is stale.
    const gen = (genRef.current += 1);
    setPhase({ name: 'loading' });
    seenRef.current = new Set();
    setChips([]);
    setPage(0);
    setHasMore(false);
    setMoreError(false);
    try {
      const first =
        kind === 'trending'
          ? await fetchTrendingPage(client, 1)
          : await fetchDiscoverPage(client, kind, sort, genreId, 1, decadeId);
      if (gen !== genRef.current) {
        return;
      }
      appendChips(first.chips);
      setPage(1);
      setHasMore(first.hasMore);
      setPhase(first.chips.length === 0 ? { name: 'empty' } : { name: 'ready' });
    } catch (error) {
      void error;
      if (gen !== genRef.current) {
        return;
      }
      setPhase({ name: 'error' });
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
        setPhase(ok ? { name: 'ready' } : { name: 'error' });
      } else {
        const currentMode = modeRef.current;
        const feed = currentMode === 'trending' ? 'trending' : kindForMode(currentMode);
        if (feed !== null) {
          await loadFeed(feed);
        }
      }
    } catch (error) {
      void error;
      if (gen !== genRef.current) {
        return;
      }
      setPhase({ name: 'error' });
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
    try {
      const res = await fetchPeoplePage(client, pageToLoad);
      if (gen !== genRef.current) {
        return false;
      }
      appendPeople(res.cards);
      setPeoplePage(pageToLoad);
      setPeopleHasMore(res.hasMore);
      // Mobile UI audit FIX-1: a successful first page clears the people
      // error flag — the render order puts the peopleError branch BEFORE the
      // data branches, so a stale «Не удалось загрузить людей» overlay would
      // otherwise render over successfully loaded people rows (e.g. after a
      // retry that succeeded).
      if (pageToLoad === 1) {
        setPeopleError(false);
      }
      return true;
    } catch (error) {
      void error;
      if (gen !== genRef.current) {
        return false;
      }
      // First page failure with nothing rendered yet -> dedicated people
      // error state with a visible retry (no footer exists without rows).
      if (pageToLoad === 1 && people.length === 0) {
        setPeopleError(true);
      } else {
        setMoreError(true);
      }
      return false;
    }
  }

  // Mobile UI audit FIX-12: synchronous re-entry guard for loadMore — the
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
      try {
        await loadPeople(peoplePage + 1);
      } finally {
        loadInFlightRef.current = false;
        setLoadingMore(false);
      }
      return;
    }
    const client = clientRef.current;
    if (client === null || !hasMore) {
      return;
    }
    loadInFlightRef.current = true;
    setLoadingMore(true);
    setMoreError(false);
    try {
      const next = page + 1;
      const res =
        mode === 'trending'
          ? await fetchTrendingPage(client, next)
          : await fetchDiscoverPage(
              client,
              kindForMode(mode) as MediaKind,
              sortId,
              selectedGenre,
              next,
              decade,
            );
      if (gen !== genRef.current) {
        return;
      }
      appendChips(res.chips);
      setPage(next);
      setHasMore(res.hasMore);
    } catch (error) {
      void error;
      if (gen !== genRef.current) {
        return;
      }
      setMoreError(true);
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
    setPeopleError(false);
    const kind = kindForMode(id);
    if (id === 'trending') {
      void loadFeed('trending');
      return;
    }
    if (kind !== null) {
      // Greptile PR #79: genre ids are per-kind (TMDB movie and TV lists
      // differ), so switching films<->series must drop the stale selection
      // BEFORE loadFeed reads it (its default genreId would carry the old
      // kind's id into the new feed) and let the panel refetch for the
      // new kind (genresKindRef gate in onFilterToggle).
      if (genresKindRef.current !== null && genresKindRef.current !== kind) {
        setSelectedGenre(null);
        setGenres([]);
        genresKindRef.current = null;
        // CodeRabbit PR #79: an OPEN filter panel must show the new kind's
        // genres immediately; the toggle-only fetch in onFilterToggle would
        // leave the visible panel empty until close+reopen.
        if (filterOpen && clientRef.current !== null) {
          genresKindRef.current = kind;
          requestGenres(clientRef.current, kind);
        }
      }
      void loadFeed(kind, sortId, genresKindRef.current === kind ? selectedGenre : null, decade);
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

  function onSortPress() {
    // Sorting applies to the discover feeds only («В тренде» is fixed
    // popularity order — the TMDB home-page feed has no sort control).
    if (mode === 'trending' || mode === 'people') {
      return;
    }
    const next = SORT_ORDER[(SORT_ORDER.indexOf(sortId) + 1) % SORT_ORDER.length];
    if (next === undefined) {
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
      .then((list) => {
        // CodeRabbit PR #79: apply only while this request still owns the
        // genre state - a films response landing after a series switch must
        // not populate the series panel with movie genre ids.
        if (genreReqRef.current !== req || genresKindRef.current !== kind) {
          return;
        }
        setGenres(list);
      })
      .catch(() => {
        if (genreReqRef.current !== req) {
          return;
        }
        // Reset the marker so the next open retries the fetch.
        genresKindRef.current = null;
      });
  }

  function onFilterToggle() {
    const next = !filterOpen;
    setFilterOpen(next);
    const kind = kindForMode(mode);
    // Greptile PR #79: fetch per kind - after a films<->series switch the
    // cached list belongs to the other kind (genresKindRef was reset in
    // onModePress), so it must be refetched for the current kind.
    if (next && kind !== null && genresKindRef.current !== kind && clientRef.current !== null) {
      genresKindRef.current = kind;
      requestGenres(clientRef.current, kind);
    }
  }

  function onGenrePress(id: number | null) {
    setSelectedGenre(id);
    const kind = kindForMode(mode);
    if (kind !== null) {
      void loadFeed(kind, sortId, id, decade);
    }
  }

  function onDecadePress(value: number | null) {
    setDecade(value);
    const kind = kindForMode(mode);
    if (kind !== null) {
      void loadFeed(kind, sortId, selectedGenre, value);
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
    resolveTmdbKey()
      .then((key) => {
        if (cancelled) {
          return;
        }
        if (key === undefined) {
          setPhase({ name: 'noKey' });
        } else {
          void boot(key);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setPhase({ name: 'error' });
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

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

  // Task 5 overlay derivation: the stack top (detail) renders over the person
  // behind it; both null = nothing open.
  const topChip = backStack.stack[backStack.stack.length - 1];
  const overlayChip = topChip !== undefined ? topChip : null;
  const overlayPerson = backStack.person;

  // Redesign Task 3 Step 2: trending rows — 8 chips per row (buildRows,
  // Task 1); loadMore appends into `chips`, so the rows recompute
  // automatically (infinite scroll preserved).
  // Senior follow-up (device-smoke ruling): rows EXCLUDE the hero chips —
  // dedupe by key against the same first-5 set HeroCarousel shows, so row 1
  // does not repeat hero titles. pickHeroChips (Task 1) reused unchanged.
  // CodeRabbit PR #93 C4: trending renders only hero + rows, so a dropped
  // short tail would be unreachable once pagination ends (hasMore ===
  // false) — keepShortTail retains it then.
  const heroKeys = new Set(pickHeroChips(chips, HERO_CHIP_COUNT).map((chip) => chip.key));
  const heroRows =
    mode === 'trending'
      ? buildRows(chips.filter((chip) => !heroKeys.has(chip.key)), ROW_SIZE, !hasMore)
      : [];

  const footer =
    loadingMore || moreError ? (
      loadingMore ? (
        <Text style={styles.footerText}>Загрузка…</Text>
      ) : (
        <View style={styles.footerBlock}>
          <Text style={styles.footerText}>Не удалось загрузить ещё</Text>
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

  function retryPeople() {
    setPeopleError(false);
    setPeopleLoading(true);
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
      content = (
        <View style={[styles.rowItem, { width: windowWidth - 32 }]}>
          {showImages ? posterBlock(photo, thumbWidth, thumbHeight, radius.md) : null}
          <View style={styles.rowInfo}>
            <Text style={styles.rowTitle} numberOfLines={2}>
              {title}
            </Text>
            {meta !== '' ? <Text style={styles.rowMeta}>{meta}</Text> : null}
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
    } else {
      content = (
        <View style={[styles.card, { width: cardWidth }]}>
          {showImages ? posterBlock(photo, cardWidth, posterHeight, radius.md) : null}
          <Text style={styles.cardTitle} numberOfLines={1}>
            {title}
          </Text>
          {meta !== '' ? <Text style={styles.cardMeta}>{meta}</Text> : null}
        </View>
      );
    }
    if (item.kind === 'chip') {
      // Plan 2026-12-28: tapping a card opens the material detail window
      // (Task 5: pushChip onto the detail stack).
      // Redesign Task 3 Step 3: focus style — accent ring + scale 1.05
      // while pressed (Pressable's pressed state is driven by the
      // onPressIn/onPressOut pair).
      return (
        <Pressable
          onPress={() => openChip(item.chip)}
          // Greptile PR #93 P2 (F6) rework: scale-only Pressable style —
          // transform never shifts layout; the accent ring is drawn as an
          // ABSOLUTE overlay inside the tile (function-children), so the
          // tile's outer size is constant in ALL modes (trending-row pitch
          // 52+8=60 = ROW_SNAP_STEP, grid cardWidth formula and
          // detailed/simple rows all preserved). pointerEvents="none"
          // keeps taps passing through the ring.
          style={({ pressed }) => (pressed ? { transform: [{ scale: FOCUS_SCALE }] } : undefined)}
        >
          {({ pressed }) => (
            <>
              {content}
              {pressed ? <View style={styles.focusRing} pointerEvents="none" /> : null}
            </>
          )}
        </Pressable>
      );
    }
    // Plan 2026-12-29 (spec §1): person tiles open the person overlay
    // (catalog-stack pushPerson); same focus style as the chip tiles.
    return (
      <Pressable
        onPress={() => openPerson(item.person)}
        style={({ pressed }) => (pressed ? { transform: [{ scale: FOCUS_SCALE }] } : undefined)}
      >
        {({ pressed }) => (
          <>
            {content}
            {pressed ? <View style={styles.focusRing} pointerEvents="none" /> : null}
          </>
        )}
      </Pressable>
    );
  }

  return (
    <View style={styles.container}>
      {/* Owner 2026-12-25 (rev 2): control row in the old title spot —
          modes, search (no-op until variant chosen), sort cycle, genre
          filter, grid layout cycle.
          Redesign Task 3 Step 1: ModeSegments (Task 2) replaces the mode
          tabs — same MODES ids/labels, people/search unchanged. Its
          onPress is (id: string) => void; ids come from MODES only, so the
          cast back to Mode is safe. */}
      <ModeSegments modes={MODES} active={mode} onPress={(id) => onModePress(id as Mode)} />
      <View style={styles.filterRow}>
        {/* Mobile UI audit FIX-8: placeholder until the search variant lands
            (owner 2026-12-25: no-op) — disabled + dimmed so the control reads
            as inert instead of dead. */}
        <Pressable style={[styles.filterChip, styles.filterChipDisabled]} disabled>
          <Text style={styles.filterText}>Поиск</Text>
        </Pressable>
        {/* Sort/genres are discover-only; the trending feed has neither. */}
        {mode === 'films' || mode === 'series' ? (
          <>
            <Pressable
              style={styles.filterChip}
              onPress={onSortPress}
              accessibilityRole="button"
            >
              <Text style={styles.filterText}>Сорт: {SORT_LABELS[sortId]}</Text>
            </Pressable>
            <Pressable
              style={[
                styles.filterChip,
                filterOpen || selectedGenre !== null || decade !== null
                  ? styles.filterChipActive
                  : null,
              ]}
              onPress={onFilterToggle}
              accessibilityRole="button"
              accessibilityState={{
                selected: filterOpen || selectedGenre !== null || decade !== null,
              }}
            >
              <Text
                style={[
                  styles.filterText,
                  filterOpen || selectedGenre !== null || decade !== null
                    ? styles.filterTextActive
                    : null,
                ]}
              >
                Фильтры
              </Text>
            </Pressable>
          </>
        ) : null}
        {/* Review fix (whole-branch, IMPORTANT): the trending layout is
            hero + snap rows with fixed tile sizes — it ignores gridMode, so
            the «Сетка» chip would be a visible no-op in the default mode. */}
        {mode !== 'trending' ? (
          <Pressable
            style={styles.filterChip}
            onPress={onGridPress}
            accessibilityRole="button"
          >
            <Text style={styles.filterText}>Сетка: {GRID_LABELS[gridMode]}</Text>
          </Pressable>
        ) : null}
      </View>

      {filterOpen && (mode === 'films' || mode === 'series') ? (
        <View style={styles.filterPanel}>
          <ScrollView
            horizontal
            style={styles.genreScroll}
            showsHorizontalScrollIndicator={false}
          >
            <Pressable
              style={[styles.genreChip, selectedGenre === null ? styles.filterChipActive : null]}
              onPress={() => onGenrePress(null)}
              accessibilityRole="button"
              accessibilityState={{ selected: selectedGenre === null }}
            >
              <Text
                style={[styles.filterText, selectedGenre === null ? styles.filterTextActive : null]}
              >
                Все
              </Text>
            </Pressable>
            {genres.map((g) => (
              <Pressable
                key={g.id}
                style={[styles.genreChip, selectedGenre === g.id ? styles.filterChipActive : null]}
                onPress={() => onGenrePress(g.id)}
                accessibilityRole="button"
                accessibilityState={{ selected: selectedGenre === g.id }}
              >
                <Text style={[styles.filterText, selectedGenre === g.id ? styles.filterTextActive : null]}>
                  {g.name}
                </Text>
              </Pressable>
            ))}
          </ScrollView>
          {/* «Год» decades — same filter family as themoviedb.org/movie, /tv. */}
          <ScrollView
            horizontal
            style={styles.genreScroll}
            showsHorizontalScrollIndicator={false}
          >
            <Pressable
              style={[styles.genreChip, decade === null ? styles.filterChipActive : null]}
              onPress={() => onDecadePress(null)}
              accessibilityRole="button"
              accessibilityState={{ selected: decade === null }}
            >
              <Text
                style={[styles.filterText, decade === null ? styles.filterTextActive : null]}
              >
                Все годы
              </Text>
            </Pressable>
            {DECADES.map((d) => (
              <Pressable
                key={d}
                style={[styles.genreChip, decade === d ? styles.filterChipActive : null]}
                onPress={() => onDecadePress(d)}
                accessibilityRole="button"
                accessibilityState={{ selected: decade === d }}
              >
                <Text style={[styles.filterText, decade === d ? styles.filterTextActive : null]}>
                  {d}-е
                </Text>
              </Pressable>
            ))}
          </ScrollView>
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
          <Text style={styles.noKeyHint}>Не удалось загрузить каталог</Text>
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
          <Text style={styles.noKeyHint}>Не удалось загрузить людей</Text>
          <OmpButton label="Повторить" padHorizontal={24} onPress={retryPeople} />
        </View>
      ) : mode === 'trending' && chips.length > 0 ? (
        // Redesign Task 3 Step 2: hero (Task 2 HeroCarousel — first 5 chips,
        // taps open the detail overlay via stack push) as the list header +
        // snap-scroll rows of 8 chips. Infinite scroll preserved: the
        // FlatList endReached feeds the existing loadMore path (ScrollView
        // has no onEndReached in RN 0.89); appended chips recompute heroRows.
        // Empty trending falls through to the shared empty state below
        // (HeroCarousel renders null on an empty set — parent owns it).
        <FlatList
          data={heroRows}
          keyExtractor={(_row, index) => `row-${index}`}
          showsVerticalScrollIndicator={false}
          onEndReached={() => void loadMore()}
          onEndReachedThreshold={0.6}
          contentContainerStyle={styles.trendingContent}
          ListHeaderComponent={
            <HeroCarousel chips={chips} onPress={openChip} />
          }
          renderItem={({ item: row, index }) => (
            <View style={styles.rowWrap}>
              {/* Senior follow-up (device-smoke ruling): first row carries
                  the «Популярное» label; remaining rows stay unlabeled. */}
              {index === 0 ? <Text style={styles.rowLabel}>Популярное</Text> : null}
              <ScrollView
                horizontal
                style={styles.rowScroll}
                showsHorizontalScrollIndicator={false}
                // Fix round 1 (CRITICAL): tiles had zero gap, so tile i
                // started at 52*i while snap targets were 60*k — every snap
                // landed off. Gap makes the layout match ROW_SNAP_STEP (52+8).
                contentContainerStyle={{ gap: GRID_GAP }}
                snapToInterval={ROW_SNAP_STEP}
                snapToAlignment="start"
                decelerationRate="fast"
              >
                {row.map((chip) => (
                  <Pressable
                    key={chip.key}
                    onPress={() => openChip(chip)}
                    // CodeRabbit PR #93 C5: poster-only tiles carry no text
                    // (Image or empty fallback View) — name them for a11y.
                    accessibilityLabel={chip.title}
                    // Greptile PR #93 P2 (F6) rework: scale-only style; the
                    // accent ring is an absolute overlay (radius.md, matching
                    // the poster corners) — tile outer stays 52×76, row pitch
                    // 52+8=60 = ROW_SNAP_STEP (snap alignment preserved).
                    style={({ pressed }) => (pressed ? { transform: [{ scale: FOCUS_SCALE }] } : undefined)}
                  >
                    {({ pressed }) => (
                      <>
                        {posterBlock(chip.poster, ROW_TILE_WIDTH, ROW_TILE_HEIGHT, radius.md)}
                        {pressed ? (
                          <View style={styles.focusRingPoster} pointerEvents="none" />
                        ) : null}
                      </>
                    )}
                  </Pressable>
                ))}
              </ScrollView>
            </View>
          )}
          ListFooterComponent={footer}
        />
      ) : visibleItems.length === 0 ? (
        <View style={styles.centerBlock}>
          <Text style={styles.noKeyHint}>Пока нет данных</Text>
        </View>
      ) : (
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
      )}

      {/* Plan 2026-12-28: the detail window covers the catalog while open.
          Plan 2026-12-29 (Task 5): the overlay renders the stack top (detail)
          or the person behind it; onClose pops one level via the
          catalog-stack helper (stack first, person last). */}
      {overlayChip !== null && clientRef.current !== null ? (
        <View style={styles.detailOverlay}>
          <CatalogDetailScreen
            // Greptile PR #94 P1 (F3): key per chip — React remounts the screen
            // on a chip switch, resetting all title-specific state (watch
            // results, detail, heart) instead of reusing stale state.
            key={overlayChip.key}
            chip={overlayChip}
            client={clientRef.current}
            deps={detailDeps}
            onOpenChip={openChip}
            onClose={popOverlay}
          />
        </View>
      ) : overlayPerson !== null && clientRef.current !== null ? (
        <View style={styles.detailOverlay}>
          <PersonDetailScreen
            // Greptile PR #94 P1 (F3): key per person — remount on switch,
            // same stale-state rule as the chip overlay above.
            key={overlayPerson.key}
            person={overlayPerson}
            client={clientRef.current}
            onOpenChip={openChip}
            onClose={popOverlay}
          />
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
  filterRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginHorizontal: 16,
    marginTop: 10,
    marginBottom: 10,
  },
  filterChip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: radius.pill,
    backgroundColor: colors.surface,
  },
  // Mobile UI audit FIX-8: dimmed look for the inert placeholder chip.
  filterChipDisabled: {
    opacity: 0.45,
  },
  filterChipActive: {
    backgroundColor: colors.accent,
  },
  filterText: {
    color: colors.muted,
    fontSize: fontSize.sm,
    fontWeight: fontWeight.medium,
  },
  filterTextActive: {
    color: colors.onAccent,
  },
  filterPanel: {
    marginBottom: 2,
  },
  genreScroll: {
    flexGrow: 0,
    marginBottom: 8,
    paddingHorizontal: 16,
  },
  genreChip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: radius.pill,
    backgroundColor: colors.surface,
    marginRight: 8,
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
  grid: {
    paddingHorizontal: 16,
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
  cardMeta: {
    color: colors.muted,
    fontSize: fontSize.sm,
    fontWeight: fontWeight.regular,
    marginTop: 1,
  },
  rowItem: {
    flexDirection: 'row',
    gap: 10,
    // FIX-15: width applied inline per render (windowWidth - 32), was a
    // module-load WINDOW_WIDTH constant.
  },
  rowInfo: {
    flex: 1,
    gap: 4,
    justifyContent: 'center',
  },
  rowTitle: {
    color: colors.text,
    fontSize: fontSize.lg,
    fontWeight: fontWeight.semibold,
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
    paddingBottom: 76,
    gap: 12,
  },
  rowWrap: {
    paddingHorizontal: 16,
  },
  rowScroll: {
    flexGrow: 0,
  },
  // Senior follow-up: first-row section label — small muted heading
  // (tokens-only, catalog-screen muted-text convention).
  rowLabel: {
    color: colors.muted,
    fontSize: fontSize.md,
    fontWeight: fontWeight.semibold,
    marginBottom: 6,
  },
  // Redesign Task 3 Step 3: focus style — yellow (accent) ring + scale.
  // Greptile PR #93 P2 (F6) rework: the ring is an ABSOLUTE overlay drawn
  // INSIDE the tile (Pressable function-children), NOT a borderWidth on the
  // Pressable — any border on the Pressable grows the tile's outer size
  // while pressed (trending-row pitch must stay 52+8=60 = ROW_SNAP_STEP;
  // the grid cardWidth formula assumes no border). Overlay + scale never
  // change layout; the render sites pass pointerEvents="none" so taps pass
  // through. focusRing matches square-corner content (card/detailed/simple
  // rows); focusRingPoster matches the poster's radius.md corners.
  focusRing: {
    ...StyleSheet.absoluteFill,
    borderWidth: 2,
    borderColor: colors.accent,
  },
  focusRingPoster: {
    ...StyleSheet.absoluteFill,
    borderWidth: 2,
    borderColor: colors.accent,
    borderRadius: radius.md,
  },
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
  detailOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: colors.bg,
  },
});