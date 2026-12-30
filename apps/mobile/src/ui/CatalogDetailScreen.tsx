/**
 * Catalog detail screen (plan 2026-12-28-catalog-detail Task 3) - the
 * «материал» window opened by tapping a catalog card: TMDB-style description
 * (backdrop, titles, year/date, rating, genres, overview, runtime/seasons,
 * top-10 cast) plus the «Смотреть» action: parsersSearch fan-out over the
 * billing registry -> WatchSheet bottom list -> magnet handoff into the
 * SELECTED TorrServer source (torrentHandoff.addMagnetToSource; the handoff
 * target is the user's LATEST selection - the App-shared selection ref,
 * Greptile PR #92
 * P1 r2 - seeded from persisted state when nothing was chosen this session).
 *
 * Full-screen overlay rendered by CatalogScreen; closed by swiping right on
 * the card or by the Android hardware back button (BackHandler, registered
 * while mounted). The card slides in from the right, so the previous screen
 * stays visible under it during the transition.
 * Russian labels are hardcoded (CatalogScreen pattern; i18n not in scope).
 * Fixed user-facing strings only - upstream failure messages are never shown
 * (ADR-023 hygiene, detailWatch.ts).
 *
 * Plan 2026-12-29-mobile-catalog-extension (Task 4) adds: the heart toggle
 * (local favorites, spec §4), the «Трейлер» CTA -> TrailerSheet embed (spec
 * §2), the «Похожее» row (spec §3; taps through the parent onOpenChip stack
 * push) and the AuthModal retry for handoff auth_failed (spec §5, pure
 * decision in services/handoffRetry.ts).
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentRef,
} from 'react';
import {
  Animated,
  BackHandler,
  Easing,
  FlatList,
  Linking,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import type { SecretStore } from '@omp/torrserver';
import { colors, fontSize, fontWeight, radius } from './tokens';
import { OmpButton, OmpImage } from './components';
import { CinematicBackdrop } from './CinematicBackdrop';
import { useSwipeBack } from './use-swipe-back';
import { capitalizeFirst } from './card-title';
import { AuthModal } from './AuthModal';
import { TrailerSheet } from './TrailerSheet';
import { WatchSheet } from './WatchSheet';
import type { Chip, MediaKind } from '../../../client/src/tmdb/catalog';
import type { TmdbClient } from '../../../client/src/tmdb/client';
import type { PersonCard } from '../data/tmdb-people';
import {
  chipRefFromKey,
  fetchMediaDetail,
  fetchSeasonEpisodes,
  formatAirDate,
  formatDuration,
  formatSeasonsEpisodes,
  formatVoteCount,
  isFutureAirDate,
  type DetailCollection,
  type DetailEpisode,
  type MediaDetail,
} from '../data/tmdb-details';
import type { BillingClient } from '../services/billing';
import { isTmdbNetworkError } from '../data/tmdb-network';
import { OfflineNotice } from './OfflineNotice';
import type { StorageLike } from '../services/backendAuth';
import { errorTag } from '../services/errorTag';
import {
  getFavorites,
  subscribeFavorites,
  toggleFavorite,
  type FavoriteRecord,
} from '../services/favorites';
import { recordWatched } from '../services/history';
import type { MobileDiscovery } from '../services/torrserverDiscovery';
import {
  defaultSortKey,
  isValidParserBaseUrl,
  searchParsers,
  sortResults,
  type TorrentResult,
} from '../services/parsersSearch';
import { addMagnetToSource, type HandoffCancellation, type HandoffOutcome } from '../services/torrentHandoff';
import { saveCredentialsAndRetry } from '../services/torrserverTrustFlow';
import { createRetryGuard, shouldRetryAfterAuth, type RetryGuard } from '../services/handoffRetry';
import {
  emptySearchMessage,
  handoffOutcomeMessage,
  noParsersSearchMessage,
  HANDOFF_ADDED_MESSAGE,
  RESULT_RENDER_CAP,
} from '../services/detailWatch';
import {
  isSelectionStale,
  resolveHandoffTarget,
  type HandoffSelectionRef,
} from '../services/handoffSelection';

/** Minimal local-engine selection seam - the shape of app/engine.ts
 * LocalEngineControl.isActive(). Greptile PR #92 P1 (r2): this is now ONLY
 * the fallback seed for the null-selection case (an active engine wins over
 * the saved HTTP source, fail-closed, same rule as the TorrServerScreen seed
 * effect); the authoritative target is the App-shared latest-selection ref
 * (services/handoffSelection.ts), so an HTTP source selected AFTER the engine
 * is no longer over-blocked by the engine's state. */
export interface LocalEngineSelection {
  isActive(): boolean;
}

/** Watch-flow dependencies threaded from the App composition root (billing
 * client + the memoized storage/secrets seams + discovery); null entries mean
 * the wiring is not loaded yet and «Смотреть» reports it. */
export interface DetailDeps {
  billing: BillingClient | null;
  ensureStorage: () => Promise<StorageLike>;
  ensureSecrets: () => Promise<SecretStore>;
  discovery: MobileDiscovery | null;
  /** Greptile PR #92 P1 (r2): the local-engine state used ONLY to seed the
   * null-selection fallback (LocalEngineControl, app/engine.ts). */
  localEngine: LocalEngineSelection;
  /** Greptile PR #92 P1 (r2): the App-owned latest-selection ref shared with
   * TorrServerScreen (services/handoffSelection.ts) - the authoritative
   * handoff target whenever an explicit selection exists. */
  selection: HandoffSelectionRef;
}

type DetailPhase =
  | { name: 'loading' }
  | { name: 'ready'; detail: MediaDetail; stale: boolean }
  | { name: 'error'; offline: boolean };

type WatchPhase =
  | { name: 'idle' }
  | { name: 'searching' }
  | { name: 'results'; results: TorrentResult[] }
  | { name: 'handingoff'; results: TorrentResult[] };

type EpisodesPhase =
  | { name: 'idle' | 'loading' }
  | { name: 'error'; offline: boolean }
  | { name: 'ready'; episodes: DetailEpisode[]; stale: boolean };

/** Overview collapse threshold: shorter texts never show the «Ещё» link. */
const OVERVIEW_COLLAPSE_CHARS = 220;
const OVERVIEW_COLLAPSED_LINES = 4;
/** Heart glyph: U+FE0E forces the text presentation so the accent/muted
 * token color applies (owner 2026-12-29: the plain ♥ rendered as a red emoji). */
const HEART_GLYPH = '\u2665\uFE0E';

/** Owner 2026-12-29: a season list longer than this shows the floating
 * «Наверх» button once the page is scrolled down. */
const EPISODES_TOP_BUTTON_MIN = 30;


/** Spec 2026-12-29 §5: the handoff that answered `auth_failed` - the pending
 * magnet + its target source stay held HERE (the detail screen, not the App
 * instance) so the AuthModal submit can re-run exactly one handoff. */
interface AuthPending {
  sourceId: string;
  magnet: string;
  /** Source title for the modal subtitle (discovery lookup, fallback sourceId). */
  serverLabel: string;
  outcome: HandoffOutcome;
  /** Greptile PR #94 P1 (F1): the selection generation the handoff attempt
   *  STARTED with - onAuthSubmit aborts the retry if the selection moved
   *  after the attempt began (isSelectionStale), so the retry can never
   *  dispatch to a server the user already left (CodeRabbit PR #94
   *  follow-up: the value is the attempt-start generation, captured BEFORE
   *  any await - a selection change between dispatch and modal arming must
   *  NOT silently re-target the pending object). */
  generation: number;
}

export function CatalogDetailScreen(props: {
  chip: Chip;
  client: TmdbClient;
  deps: DetailDeps;
  onClose: () => void;
  /** Spec 2026-12-29 §3: «Похожее» tile tap - the parent pushes the chip onto
   * the detail stack (Task 5 wires CatalogScreen). Optional until then; tiles
   * render inert (never dead-pressable) without a handler. */
  onOpenChip?: (chip: Chip) => void;
  /** Owner design pass 2026-12-29: cast tile tap opens the person screen. */
  onOpenPerson?: (person: PersonCard) => void;
  /** Owner design pass 2026-12-29: genre chip tap opens the catalog filtered
   * by that TMDB genre id (same kind's genre id space). */
  onSelectGenre?: (kind: MediaKind, genreId: number) => void;
  /** Owner 2026-12-30: collection block tap - the parent pushes the
   * collection layer on the detail stack. */
  onOpenCollection?: (collection: DetailCollection) => void;
  /** False for a covered layer: hardware Back belongs to the top layer only. */
  active?: boolean;
  /** Called once when the close animation starts (overlay stack guard). */
  onCloseStart?: () => void;
}) {
  const {
    chip,
    client,
    deps,
    onClose,
    onOpenChip,
    onOpenPerson,
    onSelectGenre,
    onOpenCollection,
    active = true,
    onCloseStart,
  } = props;
  const [phase, setPhase] = useState<DetailPhase>({ name: 'loading' });
  const [watch, setWatch] = useState<WatchPhase>({ name: 'idle' });
  // Plan 2026-12-28-catalog-redesign Task 4: the results list lives in the
  // WatchSheet overlay (not inline); the sheet is open for results/handingoff.
  const sheetOpen = watch.name === 'results' || watch.name === 'handingoff';
  const [watchError, setWatchError] = useState('');
  const [handoffMessage, setHandoffMessage] = useState('');
  // Greptile PR #92 P2: rendered-row cap for the combined results list (up to
  // 200 rows per parser); «показать ещё» raises it in RESULT_RENDER_CAP
  // steps. Reset on every new result set (onSearch).
  const [resultsShown, setResultsShown] = useState(RESULT_RENDER_CAP);
  // A chip with an unparseable key can never open: close once on mount.
  const closedRef = useRef(false);
  // CodeRabbit PR #92 (Minor): the in-flight handoff's abort controller, so
  // closing/unmounting the overlay invalidates the pending attempt (the
  // service re-checks the token at its final dispatch, after its TLS and
  // credential waits).
  const handoffControllerRef = useRef<AbortController | null>(null);
  // Greptile PR #93 P1 (F2): monotonic attempt counter. Every async state
  // write of an attempt (handoff messages + the finally setWatch) checks
  // ownership first, so a stale attempt - user closed the sheet and started
  // a SECOND handoff - can never clobber the running attempt's state with
  // its captured results/messages.
  const handoffAttemptRef = useRef(0);

  // Plan 2026-12-29 Task 4 (spec §2): the trailer bottom sheet - opened only
  // from the «Трейлер» CTA (hidden when detail.trailerKey is null).
  const [trailerOpen, setTrailerOpen] = useState(false);
  // Plan 2026-12-29 Task 4 (spec §4): favorites key set - re-rendered on every
  // toggle so the heart in the poster's top-right corner reflects the local
  // store (offline, no TMDB).
  const [favoriteKeys, setFavoriteKeys] = useState<ReadonlySet<string>>(
    () => new Set(getFavorites().map((fav) => fav.key)),
  );
  // Spec §5: the pending handoff held while the AuthModal collects credentials
  // (null = modal closed). The modal renders INSIDE this detail (builder
  // ruling: excludes the navigate('home') side effect of the App instance).
  const [authPending, setAuthPending] = useState<AuthPending | null>(null);
  // Greptile PR #94 P1 (F2): mirror of authPending - onAuthSubmit holds the
  // pending across its awaits, so cancel (onCancel) and unmount clear the ref
  // too; the callback re-checks identity after the save resolves and never
  // starts a cancelled retry.
  const authPendingRef = useRef<AuthPending | null>(null);
  // Spec §5: single-use retry guard - the re-run fires exactly once per
  // auth failure (armed fresh when the modal opens for a new failure).
  const retryGuardRef = useRef<RetryGuard | null>(null);
  // Owner design pass 2026-12-29: overview expand toggle + season/episode list.
  const [overviewExpanded, setOverviewExpanded] = useState(false);
  const [seasonNumber, setSeasonNumber] = useState<number | null>(null);
  const [episodesPhase, setEpisodesPhase] = useState<EpisodesPhase>({ name: 'idle' });
  // Owner 2026-12-29: the episode list can be collapsed; a long list shows a
  // floating «Наверх» button once the page is scrolled down.
  const [episodesCollapsed, setEpisodesCollapsed] = useState(false);
  const [showTopButton, setShowTopButton] = useState(false);
  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  // Request token for the season episode fetch: a late response for a season
  // the user already left must not replace the current list.
  const episodesReqRef = useRef(0);
  // Owner 2026-12-29: «Назад» = свайп вправо по карточке (подсказка на
  // постере). Жест выключен, пока открыта шторка (WatchSheet/Trailer/Auth).
  // Owner 2026-12-30: въезд/выезд слоя и свайп - общий хук useSwipeBack.
  const {
    animatedStyle,
    panHandlers,
    close: closeAnimated,
    onLayerLayout,
  } = useSwipeBack({
    enabled: !sheetOpen && !trailerOpen && authPending === null,
    onClose,
    onCloseStart,
  });
  // Owner 2026-12-30: подсказка «Свайп вправо - назад» плавно исчезает через
  // 3,5 с после открытия карточки.
  const hintOpacity = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    const timer = setTimeout(() => {
      Animated.timing(hintOpacity, {
        toValue: 0,
        duration: 400,
        easing: Easing.out(Easing.quad),
        useNativeDriver: true,
      }).start();
    }, 3500);
    return () => clearTimeout(timer);
  }, [hintOpacity]);

  useEffect(() => {
    return subscribeFavorites(() => {
      setFavoriteKeys(new Set(getFavorites().map((fav) => fav.key)));
    });
  }, []);

  useEffect(
    () => () => {
      // Greptile PR #94 P1 (F2): unmount disarms the pending auth retry too -
      // a settling onAuthSubmit must never start the retry after unmount.
      authPendingRef.current = null;
      handoffControllerRef.current?.abort();
    },
    [],
  );

  // Memoized: chipRefFromKey returns a fresh object per call, and an unstable
  // `ref` would re-run the load/effect deps on every render (Maximum update
  // depth exceeded, device smoke 2026-12-28).
  const ref = useMemo(() => chipRefFromKey(chip.key), [chip.key]);

  // Hardware Back / iOS accessibility escape: dismiss the topmost sheet or
  // prompt first, then close this layer (one step per action). Shared by the
  // BackHandler and onAccessibilityEscape (CodeRabbit PR #95).
  const handleBack = useCallback((): boolean => {
    // CodeRabbit PR #94 F-C: with the AuthModal visible, Back dismisses the
    // modal ALONE (the same cancellation as its Cancel button) - it must
    // never close the sheet/detail behind it.
    if (authPending !== null) {
      authPendingRef.current = null;
      setAuthPending(null);
      return true;
    }
    // Plan 2026-12-29 Task 4 (spec §2): the trailer sheet closes FIRST, the
    // same one-step-per-press rule the WatchSheet follows below.
    if (trailerOpen) {
      setTrailerOpen(false);
      return true;
    }
    if (sheetOpen) {
      // Greptile PR #93 P1 (F1): the Back path applies the SAME abort rule
      // as the sheet's onClose - closing the sheet with Back while a
      // handoff is in flight invalidates the pending attempt through its
      // controller, so the torrent can never dispatch after the user
      // closed the sheet. `watch` is a dep so the handler always reads the
      // LATEST phase (results -> handingoff keeps sheetOpen true).
      if (watch.name === 'handingoff') {
        handoffControllerRef.current?.abort();
        // CodeRabbit PR #93 (round 2): dismissal also CLAIMS the next
        // generation - abort alone does not invalidate ownership, so a stale
        // attempt settling while the user already started a fresh SEARCH
        // ('searching') would still pass ownsAttempt() and clobber it. The
        // generation bump makes ownsAttempt() false for ALL its later
        // writes, including finally and outcome/catch messages.
        ++handoffAttemptRef.current;
      }
      setWatch({ name: 'idle' });
      return true;
    }
    closeAnimated();
    return true;
  }, [closeAnimated, sheetOpen, watch, trailerOpen, authPending]);

  useEffect(() => {
    if (ref === null) {
      if (!closedRef.current) {
        closedRef.current = true;
        onClose();
      }
      return;
    }
    // Covered layers keep their listener off: hardware Back belongs to the
    // top layer only (Greptile PR #95).
    if (!active) {
      return;
    }
    const sub = BackHandler.addEventListener('hardwareBackPress', handleBack);
    return () => sub.remove();
  }, [ref, onClose, handleBack, active]);

  const load = useCallback(async () => {
    if (ref === null) return;
    setPhase({ name: 'loading' });
    try {
      const { detail, stale } = await fetchMediaDetail(client, ref.kind, ref.id);
      setPhase({ name: 'ready', detail, stale });
    } catch (error) {
      setPhase({ name: 'error', offline: isTmdbNetworkError(error) });
    }
  }, [client, ref]);

  useEffect(() => {
    void load();
  }, [load]);

  const loadEpisodes = useCallback(
    async (id: number, season: number) => {
      const req = (episodesReqRef.current += 1);
      setEpisodesPhase({ name: 'loading' });
      try {
        const { episodes, stale } = await fetchSeasonEpisodes(client, id, season);
        if (episodesReqRef.current !== req) return;
        setEpisodesPhase({ name: 'ready', episodes, stale });
      } catch (error) {
        if (episodesReqRef.current !== req) return;
        setEpisodesPhase({ name: 'error', offline: isTmdbNetworkError(error) });
      }
    },
    [client],
  );

  const loadedDetail = phase.name === 'ready' ? phase.detail : null;
  // Owner 2026-12-30: stale comes from this screen's own TMDB responses.
  const staleOffline =
    (phase.name === 'ready' && phase.stale) ||
    (episodesPhase.name === 'ready' && episodesPhase.stale);

  // TV only: auto-select the first season once the detail arrives.
  useEffect(() => {
    if (loadedDetail === null || ref === null || loadedDetail.seasonsList.length === 0) {
      return;
    }
    setSeasonNumber((current) => {
      if (
        current !== null &&
        loadedDetail.seasonsList.some((season) => season.seasonNumber === current)
      ) {
        return current;
      }
      return loadedDetail.seasonsList[0]?.seasonNumber ?? null;
    });
  }, [loadedDetail, ref]);

  // Load episodes whenever the selected season changes.
  useEffect(() => {
    if (loadedDetail === null || ref === null || seasonNumber === null) return;
    void loadEpisodes(loadedDetail.id, seasonNumber);
  }, [loadedDetail, ref, seasonNumber, loadEpisodes]);

  async function onSearch(): Promise<void> {
    if (phase.name !== 'ready' || watch.name === 'searching' || watch.name === 'handingoff') {
      return;
    }
    setWatchError('');
    setHandoffMessage('');
    setWatch({ name: 'searching' });
    if (deps.billing === null) {
      setWatch({ name: 'idle' });
      setWatchError('Сервисы недоступны');
      return;
    }
    const parsers = await deps.billing.getParsers();
    if (parsers === null) {
      setWatch({ name: 'idle' });
      setWatchError('Реестр парсеров недоступен');
      return;
    }
    // Greptile PR #92 P2: a registry with no runnable parser (empty list, or
    // every parser disabled/invalid) never starts the search - show the setup
    // message instead of «ничего не найдено». Same availability rule as
    // searchParsers (enabled + valid base URL; shared isValidParserBaseUrl,
    // one definition).
    const runnable = parsers.filter(
      (parser) => parser.enabled === true && isValidParserBaseUrl(parser.publicBaseUrl),
    );
    if (runnable.length === 0) {
      setWatch({ name: 'idle' });
      setWatchError(noParsersSearchMessage());
      return;
    }
    const outcome = await searchParsers({ query: phase.detail.searchQuery, parsers });
    if (outcome.results.length === 0) {
      setWatch({ name: 'idle' });
      setWatchError(emptySearchMessage(outcome.failedParsers.length));
      return;
    }
    setResultsShown(RESULT_RENDER_CAP);
    setWatch({
      name: 'results',
      results: sortResults(outcome.results, defaultSortKey(outcome.results), 'desc'),
    });
  }

  /** Spec §5 (builder ruling): the source title for the AuthModal subtitle -
   * discovery-store lookup, falling back to the sourceId when the wiring is
   * absent or the record is gone (never an upstream string, ADR-023). */
  async function sourceTitle(sourceId: string): Promise<string> {
    if (deps.discovery === null) return sourceId;
    try {
      const source = await deps.discovery.store.get(sourceId);
      if (source === undefined) return sourceId;
      if (source.label !== undefined && source.label !== '') return source.label;
      if (source.instanceName !== '') return source.instanceName;
      return sourceId;
    } catch {
      return sourceId;
    }
  }

  /** One magnet handoff attempt: attempt ownership (Greptile PR #93 P1 F2),
   * per-attempt AbortController + sticky selection cancellation (CodeRabbit
   * PR #92), fixed-string outcome messages (ADR-023). On `auth_failed` the
   * pending magnet + target are held and the AuthModal opens (spec §5); the
   * re-run after a successful credential save goes through THIS same runner,
   * so every guard below applies to the retry as well. */
  async function runHandoffAttempt(params: {
    magnet: string;
    sourceId: string;
    results: TorrentResult[];
  }): Promise<void> {
    // Greptile PR #93 P1 (F2): claim attempt ownership BEFORE any write; all
    // async writes below are guarded by ownsAttempt().
    const attempt = ++handoffAttemptRef.current;
    const ownsAttempt = () => handoffAttemptRef.current === attempt;
    setWatch({ name: 'handingoff', results: params.results });
    setHandoffMessage('');
    // CodeRabbit PR #92 (Minor) + follow-up (sticky invalidation): one
    // cancellation token per attempt - the unmount cleanup aborts it when the
    // overlay closes, and the generation check fires when the user's selection
    // changes mid-flight. addMagnetToSource honors it at its final dispatch.
    const controller = new AbortController();
    // Mobile UI audit FIX-4: abort the PREVIOUS in-flight attempt's controller
    // before assigning this attempt's (double-tap race guard).
    handoffControllerRef.current?.abort();
    handoffControllerRef.current = controller;
    const startedGeneration = deps.selection.generation;
    const cancellation: HandoffCancellation = {
      isCancelled: () =>
        controller.signal.aborted || isSelectionStale(deps.selection, startedGeneration),
    };
    try {
      const [storage, secrets] = await Promise.all([deps.ensureStorage(), deps.ensureSecrets()]);
      const { createTrustFlowPlatform } = await import('../platform/trustFlowPlatform');
      const platform = createTrustFlowPlatform(secrets);
      const outcome = await addMagnetToSource(
        { storage, secrets, platform },
        params.sourceId,
        params.magnet,
        undefined,
        cancellation,
      );
      if (ownsAttempt()) {
        setHandoffMessage(handoffOutcomeMessage(outcome));
      }
      // Owner 2026-12-30: a successful handoff (torrent added to TorrServer)
      // goes to the local watch history; «Моё» shows it in «Продолжить».
      if (outcome.status === 'added' && loadedDetail !== null) {
        recordWatched(toStoredRecord(loadedDetail));
      }
      if (outcome.status === 'auth_failed') {
        // Spec §5: hold the pending magnet + target and open the AuthModal;
        // arm a fresh single-use guard for this failure.
        const serverLabel = await sourceTitle(params.sourceId);
        if (ownsAttempt()) {
          retryGuardRef.current = createRetryGuard();
          // Greptile PR #94 P1 (F1) + CodeRabbit PR #94 follow-up: carry the
          // generation this attempt STARTED with (startedGeneration above),
          // NOT the value read after `await sourceTitle` - a selection change
          // between dispatch and arming must make the pending stale (the
          // onAuthSubmit check aborts the retry), never re-target it.
          // Greptile PR #94 P1 (F2): the same object is mirrored into
          // authPendingRef (cancel/unmount clear both).
          const pending: AuthPending = {
            sourceId: params.sourceId,
            magnet: params.magnet,
            serverLabel,
            outcome,
            generation: startedGeneration,
          };
          authPendingRef.current = pending;
          setAuthPending(pending);
        }
      }
    } catch {
      // Fixed string only (ADR-023): the thrown message is never shown.
      if (ownsAttempt()) {
        setHandoffMessage('Не удалось добавить раздачу');
      }
    } finally {
      // Review fix (round 1): if the sheet was closed mid-handoff (scrim/«×»/
      // back -> idle), do NOT pop it back open when the attempt settles.
      // Greptile PR #93 P1 (F2): only the OWNING attempt writes.
      if (ownsAttempt()) {
        setWatch((prev) => (prev.name === 'idle' ? prev : { name: 'results', results: params.results }));
      }
    }
  }

  async function onHandoff(result: TorrentResult): Promise<void> {
    if (result.magnet === null || watch.name === 'handingoff') return;
    const results = watch.name === 'results' ? watch.results : [];
    // Greptile PR #92 P1 (r2): the target is the user's LATEST selection
    // (the App-shared ref both handoff screens write), NOT the engine state:
    // after selecting the engine the user can pick an HTTP TorrServer and
    // the handoff proceeds to THAT source. A null selection (nothing chosen
    // this session) falls back to persisted state through the same
    // fail-closed rule as the TorrServerScreen seed: an active engine wins
    // (blocked hint), otherwise the active HTTP source.
    let activeSourceId: string | null = null;
    if (deps.selection.current === null) {
      const active =
        deps.discovery === null ? undefined : await deps.discovery.getActive();
      activeSourceId = active === undefined ? null : active.sourceId;
    }
    const target = resolveHandoffTarget(
      deps.selection.current,
      deps.localEngine.isActive(),
      activeSourceId,
    );
    if (target.kind === 'blocked') {
      setHandoffMessage(handoffOutcomeMessage({ status: 'no_source' }));
      return;
    }
    await runHandoffAttempt({ magnet: result.magnet, sourceId: target.sourceId, results });
  }

  /** Spec §5: AuthModal submit - credentials through saveCredentialsAndRetry
   * (SecretStore, ADR-018); on `connected` close the modal and re-run the
   * handoff EXACTLY ONCE with the same magnet (single-use guard); any other
   * outcome returns false so the modal shows its built-in error. */
  async function onAuthSubmit(username: string, password: string): Promise<boolean> {
    const pending = authPending;
    if (pending === null) return false;
    try {
      const [storage, secrets] = await Promise.all([deps.ensureStorage(), deps.ensureSecrets()]);
      const { createTrustFlowPlatform } = await import('../platform/trustFlowPlatform');
      const saved = await saveCredentialsAndRetry(
        { storage, secrets, platform: createTrustFlowPlatform(secrets) },
        pending.sourceId,
        username,
        password,
      );
      // Greptile PR #94 P1 (F2): cancel/unmount during the save disarmed the
      // pending (ref cleared) - the retry must NOT start.
      if (authPendingRef.current !== pending) return false;
      // Greptile PR #94 P1 (F1): the selection generation moved while the
      // modal was open - the pending sourceId targets a stale server; disarm
      // and do not retry.
      if (isSelectionStale(deps.selection, pending.generation)) {
        authPendingRef.current = null;
        setAuthPending(null);
        return false;
      }
      if (!shouldRetryAfterAuth(pending.outcome, saved.status === 'connected')) {
        return false;
      }
      const guard = retryGuardRef.current;
      if (guard === null || !guard.consume()) {
        // Already retried once for this auth failure: exactly-once rule.
        return false;
      }
      authPendingRef.current = null;
      setAuthPending(null);
      const results = watch.name === 'results' ? watch.results : [];
      void runHandoffAttempt({ magnet: pending.magnet, sourceId: pending.sourceId, results });
      return true;
    } catch (error) {
      // Tag-only log (ADR-023 hygiene): the modal stays open on failure.
      console.warn('[omp] auth retry submit failed:', errorTag(error));
      return false;
    }
  }

  /** Display fields next to the key, so «Моё» (favorites and history) paints
   * offline without TMDB (Task 1 FavoriteRecord shape). */
  function toStoredRecord(detail: MediaDetail): FavoriteRecord {
    return {
      key: chip.key,
      kind: detail.kind,
      id: detail.id,
      title: detail.title,
      poster: detail.poster,
      year: detail.year,
      rating: detail.rating,
    };
  }

  /** Spec §4: heart toggle - stores the same display record as history. */
  function onToggleFavorite(detail: MediaDetail): void {
    toggleFavorite(toStoredRecord(detail));
  }

  if (ref === null) {
    return <View style={styles.container} />;
  }

  const detail = phase.name === 'ready' ? phase.detail : null;
  const isFavorite = favoriteKeys.has(chip.key);
  // Spec §2: the trailer key for the sheet + Linking fallback (narrowed once
  // here; the CTA below stays hidden while null).
  const trailerKey = detail !== null ? detail.trailerKey : null;
  const collection = detail !== null ? detail.collection : null;
  // Collection block body; the chevron is added only when the block is
  // pressable (no dead-pressable card without an onOpenCollection handler).
  const collectionBody =
    collection !== null ? (
      <>
        <OmpImage uri={collection.poster} style={styles.collectionPoster} />
        <View style={styles.collectionInfo}>
          <Text style={styles.collectionLabel}>Коллекция</Text>
          <Text style={styles.collectionName} numberOfLines={2}>
            {collection.name}
          </Text>
        </View>
      </>
    ) : null;
  // Owner 2026-12-29: одна строка «длительность (XXч.YYм) · жанры» для фильмов
  // и «N сезонов · M серий · длительность · жанры» для сериалов.
  const metaParts: string[] = [];
  if (detail !== null) {
    if (detail.kind === 'tv') {
      const counts = formatSeasonsEpisodes(detail.seasonCount, detail.episodeCount);
      if (counts !== '') metaParts.push(counts);
    }
    if (detail.runtime !== '') metaParts.push(formatDuration(detail.runtime));
  }
  const metaHead = metaParts.join(' · ');

  return (
    <Animated.View
      style={[styles.container, animatedStyle]}
      {...panHandlers}
      onLayout={onLayerLayout}
      onAccessibilityEscape={() => {
        handleBack();
      }}
    >
      <OfflineNotice visible={staleOffline} floating />
      {/* Owner 2026-12-29: кинематографический фон из постера (CinematicBackdrop)
          лежит под всем содержимым карточки и не прокручивается. */}
      <CinematicBackdrop
        posterUri={detail !== null ? (detail.backdrop ?? detail.poster) : null}
        blurRadius={40}
        overlayOpacity={0.58}
        transitionDuration={400}
        ambientGlow
      >
      {phase.name === 'loading' ? (
        <View style={styles.skeletonWrap}>
          <View style={styles.skeletonBackdrop} />
          <View style={styles.body}>
            <View style={[styles.skeletonLine, styles.skeletonTitle]} />
            <View style={[styles.skeletonLine, styles.skeletonSub]} />
            <View style={styles.skeletonChips}>
              <View style={styles.skeletonChip} />
              <View style={styles.skeletonChip} />
              <View style={styles.skeletonChip} />
            </View>
            <View style={[styles.skeletonLine, styles.skeletonText]} />
            <View style={[styles.skeletonLine, styles.skeletonText]} />
            <View style={[styles.skeletonLine, styles.skeletonText]} />
            <View style={[styles.skeletonLine, styles.skeletonTextShort]} />
          </View>
        </View>
      ) : phase.name === 'error' ? (
        <View style={styles.center}>
          <Text style={styles.muted}>
            {phase.offline ? 'Нет сети. Проверьте подключение' : 'Не удалось загрузить описание'}
          </Text>
          <View style={styles.retryWrap}>
            <OmpButton label="Повторить" padHorizontal={24} onPress={() => void load()} />
          </View>
        </View>
      ) : detail !== null ? (
        <ScrollView
          ref={scrollRef}
          style={styles.scroll}
          contentContainerStyle={styles.scrollContent}
          showsVerticalScrollIndicator={false}
          scrollEventThrottle={64}
          onScroll={(e) => {
            // Owner 2026-12-29: «Наверх» appears only for a long episode list
            // and only after the page is scrolled down.
            const next = e.nativeEvent.contentOffset.y > 900;
            if (next !== showTopButton) {
              setShowTopButton(next);
            }
          }}
        >
          {/* Owner 2026-12-29: картинка с самого верха экрана (шапки нет);
              свайп вправо - «Назад», подсказка слева вверху. Название и год
              лежат на постере снизу слева, сердечко - у правого края. */}
          <View style={styles.backdropWrap}>
            <OmpImage uri={detail.backdrop ?? detail.poster} style={styles.backdrop} />
            <Animated.View style={[styles.swipeHint, { opacity: hintOpacity }]} pointerEvents="none">
              <Text style={styles.swipeHintText}>Свайп вправо - назад</Text>
            </Animated.View>
            {/* Owner 2026-12-30: сердечко - в правом верхнем углу постера,
                статус - слева от него; название занимает всю строку снизу. */}
            <View style={styles.topRightRow}>
              {detail.status !== '' ? (
                <View style={styles.statusBadge} pointerEvents="none">
                  <Text
                    style={[
                      styles.metaChipText,
                      detail.statusTone === 'ok' ? styles.metaChipOk : null,
                      detail.statusTone === 'danger' ? styles.metaChipDanger : null,
                    ]}
                  >
                    {detail.status}
                  </Text>
                </View>
              ) : null}
              <Pressable
                onPress={() => onToggleFavorite(detail)}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel={isFavorite ? 'Убрать из избранного' : 'В избранное'}
                accessibilityState={{ checked: isFavorite }}
                style={({ pressed }) => [styles.heartPill, pressed ? { opacity: 0.85 } : null]}
              >
                <Text style={[styles.heartGlyph, isFavorite ? styles.heartActive : null]}>
                  {HEART_GLYPH}
                </Text>
              </Pressable>
            </View>
            {/* Owner 2026-12-29: rating badge sits in the poster's top-left
                corner (was a meta chip under the poster). */}
            {detail.rating !== '' ? (
              <View style={styles.ratingBadge} pointerEvents="none">
                <Text style={styles.metaChipAccent}>
                  ★ {detail.rating}
                  {detail.voteCount > 0 ? ' · ' + formatVoteCount(detail.voteCount) : ''}
                </Text>
              </View>
            ) : null}
            <View style={styles.backdropTitleRow}>
              <Text style={styles.backdropTitle} numberOfLines={2}>
                {detail.title}
                {detail.year !== '' ? ' / ' + detail.year : ''}
              </Text>
            </View>
          </View>
          <View style={styles.body}>
            {/* Owner 2026-12-29: the original title is not shown in the card
                (kept only for search). */}
            {/* Owner 2026-12-29: одна строка - длительность (XXч.YYм или
                минуты), затем жанры; для сериалов перед ней сезоны и серии. */}
            {metaHead !== '' || detail.genres.length > 0 ? (
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                style={styles.infoScroll}
                contentContainerStyle={styles.infoLine}
              >
                {metaHead !== '' ? <Text style={styles.infoMeta}>{metaHead}</Text> : null}
                {detail.genreItems.length > 0
                  ? detail.genreItems.map((genre, index) => {
                      const sep =
                        metaHead === '' && index === 0 ? '' : index === 0 ? ' · ' : ', ';
                      const name = capitalizeFirst(genre.name);
                      if (onSelectGenre === undefined) {
                        return (
                          <Text key={genre.id} style={styles.infoGenre}>
                            {sep}
                            {name}
                          </Text>
                        );
                      }
                      return (
                        <Pressable
                          key={genre.id}
                          onPress={() => onSelectGenre(detail.kind, genre.id)}
                          hitSlop={4}
                          accessibilityRole="button"
                          accessibilityLabel={genre.name}
                          style={styles.infoItem}
                        >
                          {sep !== '' ? <Text style={styles.infoMeta}>{sep}</Text> : null}
                          <Text style={styles.infoGenre}>{name}</Text>
                        </Pressable>
                      );
                    })
                  : detail.genres.length > 0
                    ? (
                        <Text style={styles.infoGenre}>
                          {(metaHead !== '' ? ' · ' : '') +
                            detail.genres.map(capitalizeFirst).join(', ')}
                        </Text>
                      )
                    : null}
              </ScrollView>
            ) : null}
            {/* Owner 2026-12-29: «Трейлер» and «Смотреть» sit right under the
                genres, in one row (trailer hidden without a YouTube key);
                «Смотреть» is the primary action and shows a spinner while
                searching. Outcome/error lines stay below the row. */}
            <View style={styles.watchWrap}>
              <View style={styles.watchRow}>
                {trailerKey !== null ? (
                  <View style={styles.watchBtn}>
                    <OmpButton
                      label="Трейлер"
                      variant="outline"
                      onPress={() => setTrailerOpen(true)}
                    />
                  </View>
                ) : null}
                <View style={styles.watchBtn}>
                  <OmpButton
                    label={watch.name === 'searching' ? 'Ищу…' : '▶ Смотреть'}
                    loading={watch.name === 'searching'}
                    disabled={watch.name === 'searching'}
                    onPress={() => void onSearch()}
                  />
                </View>
              </View>
              {watchError !== '' ? <Text style={styles.watchError}>{watchError}</Text> : null}
              {handoffMessage !== '' ? (
                <Text
                  style={
                    handoffMessage === HANDOFF_ADDED_MESSAGE
                      ? styles.watchOk
                      : styles.watchError
                  }
                >
                  {handoffMessage}
                </Text>
              ) : null}
            </View>
            {/* Owner 2026-12-30: коллекция TMDB (как на TMDB: блок «Коллекция»
                на карточке фильма -> страница коллекции со всеми частями). */}
            {collection !== null ? (
              onOpenCollection !== undefined ? (
                <Pressable
                  onPress={() => onOpenCollection(collection)}
                  hitSlop={4}
                  accessibilityRole="button"
                  accessibilityLabel={'Коллекция: ' + collection.name}
                  style={({ pressed }) => [styles.collectionCard, pressed ? { opacity: 0.85 } : null]}
                >
                  {collectionBody}
                  <Text style={styles.collectionChevron}>›</Text>
                </Pressable>
              ) : (
                <View style={styles.collectionCard}>{collectionBody}</View>
              )
            ) : null}
            {detail.overview !== '' ? (
              <>
                <Text
                  style={styles.overview}
                  numberOfLines={
                    !overviewExpanded && detail.overview.length > OVERVIEW_COLLAPSE_CHARS
                      ? OVERVIEW_COLLAPSED_LINES
                      : undefined
                  }
                >
                  {detail.overview}
                </Text>
                {detail.overview.length > OVERVIEW_COLLAPSE_CHARS ? (
                  <Pressable
                    onPress={() => setOverviewExpanded((v) => !v)}
                    hitSlop={8}
                    accessibilityRole="button"
                    style={styles.moreLinkWrap}
                  >
                    <Text style={styles.moreLink}>
                      {overviewExpanded ? 'Свернуть' : 'Ещё'}
                    </Text>
                  </Pressable>
                ) : null}
              </>
            ) : (
              <Text style={styles.muted}>Описание отсутствует</Text>
            )}

            {/* Owner design pass 2026-12-29: seasons + episode list (TV).
                Owner 2026-12-29: the episode list can be collapsed; a row
                shows name (or «Серия N») left + runtime right on line 1 and
                the air date on line 2; not-yet-aired rows are dimmed. */}
            {detail.seasonsList.length > 0 ? (
              <View style={styles.seasonsWrap}>
                <View style={styles.seasonsHeader}>
                  <Text style={styles.sectionLabel}>Сезоны</Text>
                  {episodesCollapsed ||
                  (episodesPhase.name === 'ready' && episodesPhase.episodes.length > 0) ? (
                    <Pressable
                      onPress={() => setEpisodesCollapsed((v) => !v)}
                      hitSlop={8}
                      accessibilityRole="button"
                      accessibilityState={{ expanded: !episodesCollapsed }}
                    >
                      <Text style={styles.moreLink}>
                        {episodesCollapsed ? 'Показать серии' : 'Свернуть'}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={styles.seasonRow}
                >
                  {detail.seasonsList.map((season) => {
                    const active = season.seasonNumber === seasonNumber;
                    return (
                      <Pressable
                        key={season.seasonNumber}
                        onPress={() => setSeasonNumber(season.seasonNumber)}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        style={[styles.seasonChip, active ? styles.seasonChipOn : null]}
                      >
                        <Text style={[styles.seasonText, active ? styles.seasonTextOn : null]}>
                          Сезон {season.seasonNumber}
                        </Text>
                      </Pressable>
                    );
                  })}
                </ScrollView>
                {episodesCollapsed ? null : (
                  <>
                    {episodesPhase.name === 'loading' ? (
                      <Text style={styles.muted}>Загрузка серий…</Text>
                    ) : null}
                    {episodesPhase.name === 'error' ? (
                      <>
                        <Text style={styles.muted}>
                          {episodesPhase.offline
                            ? 'Нет сети. Проверьте подключение'
                            : 'Не удалось загрузить серии'}
                        </Text>
                        {seasonNumber !== null ? (
                          <Pressable
                            onPress={() => void loadEpisodes(detail.id, seasonNumber)}
                            hitSlop={8}
                            accessibilityRole="button"
                            style={styles.moreLinkWrap}
                          >
                            <Text style={styles.moreLink}>Повторить</Text>
                          </Pressable>
                        ) : null}
                      </>
                    ) : null}
                    {episodesPhase.name === 'ready' && episodesPhase.episodes.length === 0 ? (
                      <Text style={styles.muted}>Серий нет</Text>
                    ) : null}
                    {/* Owner 2026-12-29: all episodes of the season render at once. */}
                    {episodesPhase.name === 'ready'
                      ? episodesPhase.episodes.map((episode) => {
                          const dateLabel = formatAirDate(episode.airDate);
                          const future = isFutureAirDate(episode.airDate);
                          return (
                            <View
                              key={episode.episodeNumber}
                              style={[styles.episodeRow, future ? styles.episodeRowFuture : null]}
                            >
                              <View style={styles.episodeLine}>
                                <Text style={styles.episodeName} numberOfLines={1}>
                                  {episode.name !== ''
                                    ? episode.name
                                    : 'Серия ' + String(episode.episodeNumber)}
                                </Text>
                                {episode.runtime !== '' ? (
                                  <Text style={styles.episodeRuntime} numberOfLines={1}>
                                    {formatDuration(episode.runtime)}
                                  </Text>
                                ) : null}
                              </View>
                              {dateLabel !== '' ? (
                                <Text style={styles.episodeDate}>{dateLabel}</Text>
                              ) : null}
                            </View>
                          );
                        })
                      : null}
                  </>
                )}
              </View>
            ) : null}

            {detail.cast.length > 0 ? (
              <View style={styles.castWrap}>
                <Text style={styles.sectionLabel}>В ролях</Text>
                <FlatList
                  horizontal
                  data={detail.cast}
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={styles.rowContent}
                  keyExtractor={(member) => member.name}
                  renderItem={({ item: member }) => {
                    // Owner design pass 2026-12-29: wider tile + two-line name
                    // (names were cut to «Доминик М...»); tile taps open the
                    // person screen when the member has a TMDB id.
                    const tile = (
                      <View style={styles.castItem}>
                        <OmpImage uri={member.photo} style={styles.castAvatar} />
                        <Text style={styles.castName} numberOfLines={2}>
                          {member.name}
                        </Text>
                      </View>
                    );
                    if (onOpenPerson === undefined || member.id === null) return tile;
                    const personId = member.id;
                    return (
                      <Pressable
                        onPress={() =>
                          onOpenPerson({
                            key: 'person:' + String(personId),
                            name: member.name,
                            photo: member.photo,
                          })
                        }
                        accessibilityRole="button"
                        accessibilityLabel={member.name}
                        style={({ pressed }) => (pressed ? { opacity: 0.85 } : null)}
                      >
                        {tile}
                      </Pressable>
                    );
                  }}
                />
              </View>
            ) : null}

            {detail.similar.length > 0 ? (
              <View style={styles.similarWrap}>
                {/* Plan 2026-12-29 (spec §3): «Похожее» row - tiles tap
                    through the parent's onOpenChip (detail stack, Task 5);
                    without a handler the tiles render inert (no dead taps). */}
                <Text style={styles.sectionLabel}>Похожее</Text>
                <FlatList
                  horizontal
                  data={detail.similar}
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={styles.rowContent}
                  keyExtractor={(item) => item.key}
                  renderItem={({ item }) => {
                    const tile = (
                      <View style={styles.similarItem}>
                        <OmpImage uri={item.poster} style={styles.similarPoster} />
                        <Text style={styles.similarTitle} numberOfLines={3}>
                          {item.title}
                        </Text>
                      </View>
                    );
                    if (onOpenChip === undefined) return tile;
                    return (
                      <Pressable
                        onPress={() => onOpenChip(item)}
                        accessibilityRole="button"
                        accessibilityLabel={item.title}
                      >
                        {tile}
                      </Pressable>
                    );
                  }}
                />
              </View>
            ) : null}

          </View>
        </ScrollView>
      ) : null}
      </CinematicBackdrop>
      {/* Owner 2026-12-29: floating «Наверх» for a long episode list once the
          page is scrolled down (hidden when the list is collapsed). */}
      {detail !== null &&
      !episodesCollapsed &&
      episodesPhase.name === 'ready' &&
      episodesPhase.episodes.length > EPISODES_TOP_BUTTON_MIN &&
      showTopButton ? (
        <Pressable
          onPress={() => scrollRef.current?.scrollTo({ y: 0, animated: true })}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel="Наверх"
          style={({ pressed }) => [styles.topButton, pressed ? { opacity: 0.85 } : null]}
        >
          <Text style={styles.topButtonText}>Наверх</Text>
        </Pressable>
      ) : null}
      {/* Task 4: parser results live in the bottom sheet (cap 50 + «показать
          ещё» preserved via resultsShown/RESULT_RENDER_CAP). */}
      {watch.name === 'results' || watch.name === 'handingoff' ? (
        <WatchSheet
          results={watch.results}
          visibleCount={resultsShown}
          onMore={() => setResultsShown((shown) => shown + RESULT_RENDER_CAP)}
          onClose={() => {
            // Review fix (whole-branch, MINOR): closing the sheet mid-handoff
            // aborts the in-flight attempt through its per-attempt token, so a
            // stale attempt cannot dispatch into the (possibly restarted) new
            // attempt's state. The idle transition below is unchanged.
            if (watch.name === 'handingoff') {
              handoffControllerRef.current?.abort();
              // CodeRabbit PR #93 (round 2): same dismissal-claims-generation
              // rule as the hardware-Back path - the dismissed attempt's
              // ownsAttempt() is false for all its later writes even if a
              // fresh SEARCH has already started.
              ++handoffAttemptRef.current;
            }
            setWatch({ name: 'idle' });
          }}
          onPick={(result) => void onHandoff(result)}
          busy={watch.name === 'handingoff'}
          seasons={detail !== null ? detail.seasonsList.map((season) => season.seasonNumber) : []}
          // Greptile PR #93 P2 (F3): the outcome renders INSIDE the sheet
          // (covered by the overlay at body level); the body-level message
          // below stays for the closed-sheet case.
          message={handoffMessage === '' ? null : handoffMessage}
        />
      ) : null}
      {/* Plan 2026-12-29 (spec §2): embedded trailer sheet (WebView embed);
          the «Открыть в YouTube» fallback opens the watch URL via Linking. */}
      {trailerOpen && trailerKey !== null ? (
        <TrailerSheet
          youtubeKey={trailerKey}
          onClose={() => setTrailerOpen(false)}
          onOpenExternal={() => {
            Linking.openURL('https://www.youtube.com/watch?v=' + trailerKey).catch(
              () => undefined,
            );
          }}
        />
      ) : null}
      {/* Spec §5: AuthModal for handoff auth_failed - rendered INSIDE this
          detail (builder ruling: excludes the App-instance navigate side
          effect); submit re-runs the handoff exactly once. */}
      {authPending !== null ? (
        <AuthModal
          serverLabel={authPending.serverLabel}
          onSubmit={onAuthSubmit}
          onCancel={() => {
            // Greptile PR #94 P1 (F2): cancel disarms the ref mirror too.
            authPendingRef.current = null;
            setAuthPending(null);
          }}
        />
      ) : null}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.bg,
    // Owner 2026-12-29: тень у левого края видна, пока карточка уезжает вправо.
    elevation: 8,
    shadowColor: colors.bg,
    shadowOffset: { width: -4, height: 0 },
    shadowOpacity: 0.35,
    shadowRadius: 12,
  },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 24 },
  scroll: { flex: 1 },
  // Owner design pass 2026-12-29: the Home bottom bar is hidden while this
  // overlay is open (HomeScreen overlayOpen), so only the Android gesture
  // area + a small margin stay clear (was 260 with the bar visible).
  scrollContent: { paddingBottom: 96 },
  // Owner 2026-12-30: основной постер - чёткий, поверх фона, с отступом от
  // краёв экрана, скруглёнными углами и лёгкой тенью.
  backdrop: { width: '100%', height: 240 },
  backdropWrap: {
    height: 240,
    marginHorizontal: 16,
    marginTop: 12,
    borderRadius: radius.lg,
    overflow: 'hidden',
    backgroundColor: colors.surface,
    elevation: 6,
    shadowColor: colors.bg,
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.4,
    shadowRadius: 10,
  },
  // Owner 2026-12-30: название + год на постере снизу слева; тень текста
  // держит их читаемыми на светлой картинке (сердечко - в правом верхнем
  // углу постера, в строке topRightRow).
  backdropTitleRow: {
    position: 'absolute',
    left: 16,
    right: 16,
    bottom: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  backdropTitle: {
    flex: 1,
    color: colors.text,
    fontSize: fontSize.title,
    fontWeight: fontWeight.bold,
    textShadowColor: colors.bg,
    textShadowOffset: { width: 0, height: 2 },
    textShadowRadius: 12,
  },
  // Owner 2026-12-30: подсказка свайпа - ниже рейтинга (рейтинг сверху,
  // когда подсказка исчезает, он остаётся на своём месте).
  swipeHint: {
    position: 'absolute',
    top: 40,
    left: 16,
    backgroundColor: colors.surface,
    borderRadius: radius.sm,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  // Owner 2026-12-30: статус + сердечко в правом верхнем углу постера.
  topRightRow: {
    position: 'absolute',
    top: 12,
    right: 16,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  swipeHintText: { color: colors.muted, fontSize: fontSize.sm },
  // Owner 2026-12-30: rating badge - в левом верхнем углу постера.
  ratingBadge: {
    position: 'absolute',
    top: 12,
    left: 16,
    backgroundColor: colors.surface,
    borderRadius: radius.sm,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  statusBadge: {
    backgroundColor: colors.surface,
    borderRadius: radius.sm,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  body: { paddingHorizontal: 16, paddingTop: 12, gap: 8 },
  // Owner 2026-12-29: одна строка метаданных (сезоны/серии, длительность, жанры).
  infoScroll: { flexGrow: 0 },
  infoLine: { flexDirection: 'row', alignItems: 'center' },
  infoMeta: { color: colors.muted, fontSize: fontSize.lg },
  infoGenre: { color: colors.text, fontSize: fontSize.lg },
  infoItem: { flexDirection: 'row', alignItems: 'center' },
  metaChipText: { color: colors.muted, fontSize: fontSize.sm },
  metaChipAccent: {
    color: colors.accent,
    fontSize: fontSize.sm,
    fontWeight: fontWeight.semibold,
  },
  metaChipOk: { color: colors.ok, fontWeight: fontWeight.semibold },
  metaChipDanger: { color: colors.danger, fontWeight: fontWeight.semibold },
  overview: { color: colors.text, fontSize: fontSize.xl, lineHeight: 21 },
  moreLinkWrap: { alignSelf: 'flex-start', marginTop: -4 },
  moreLink: { color: colors.accent, fontSize: fontSize.lg, fontWeight: fontWeight.medium },
  muted: { color: colors.muted, fontSize: fontSize.lg },
  castWrap: { marginTop: 8, gap: 6 },
  sectionLabel: { color: colors.text, fontSize: fontSize.xl, fontWeight: fontWeight.semibold },
  // Owner design pass 2026-12-29: 78 px tile + two-line name (names no
  // longer cut to «Доминик М...»). Avatar stays 64×64 round.
  castItem: { width: 78, marginRight: 10, gap: 4, alignItems: 'center' },
  castAvatar: { width: 64, height: 64, borderRadius: 32 },
  castName: { color: colors.text, fontSize: fontSize.md, lineHeight: 14, textAlign: 'center' },
  // Owner 2026-12-29: CTA row under the genres («Трейлер» + «Смотреть»).
  watchWrap: { marginTop: 4, gap: 8 },
  watchRow: { flexDirection: 'row', gap: 8 },
  watchBtn: { flex: 1 },
  watchError: { color: colors.muted, fontSize: fontSize.lg },
  watchOk: { color: colors.ok, fontSize: fontSize.lg, fontWeight: fontWeight.medium },
  retryWrap: { marginTop: 12 },
  // Plan 2026-12-29 (spec §4) / owner 2026-12-30: heart toggle в правом
  // верхнем углу постера, muted glyph idle / accent fill active (tokens only,
  // no icon library).
  heartPill: {
    backgroundColor: colors.surface,
    borderRadius: radius.sm,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  heartGlyph: { color: colors.muted, fontSize: fontSize.xl },
  heartActive: { color: colors.accent },
  // Owner 2026-12-30: коллекция - строка-карточка под кнопками действий.
  collectionCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    padding: 8,
  },
  collectionPoster: { width: 44, height: 66, borderRadius: radius.sm },
  collectionInfo: { flex: 1, gap: 2 },
  collectionLabel: { color: colors.muted, fontSize: fontSize.md },
  collectionName: { color: colors.text, fontSize: fontSize.xl, fontWeight: fontWeight.semibold },
  collectionChevron: { color: colors.muted, fontSize: fontSize.title, fontWeight: fontWeight.medium },
  // Plan 2026-12-29 (spec §3): «Похожее» row tiles (poster + title, cap 10
  // from mapSimilarChips).
  similarWrap: { marginTop: 8, gap: 6 },
  // Owner design pass 2026-12-29: «Похожее» tiles enlarged to 110×165.
  similarItem: { width: 110, marginRight: 12, gap: 4 },
  similarPoster: { width: 110, height: 165, borderRadius: radius.md },
  similarTitle: { color: colors.text, fontSize: fontSize.md, lineHeight: 14 },
  // Seasons + episodes (owner design pass 2026-12-29).
  seasonsWrap: { marginTop: 8, gap: 6 },
  seasonsHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  seasonRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 2,
    paddingRight: 16,
  },
  // Owner 2026-12-29: horizontal rows carry a trailing inset so the last tile
  // can scroll clear of the screen edge (not cut against it).
  rowContent: { paddingRight: 16 },
  seasonChip: {
    backgroundColor: colors.surface,
    borderRadius: radius.sm,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  seasonChipOn: { backgroundColor: colors.accent },
  seasonText: { color: colors.muted, fontSize: fontSize.md },
  seasonTextOn: { color: colors.onAccent, fontWeight: fontWeight.semibold },
  // Owner 2026-12-29: line 1 = name (or «Серия N») left + runtime right;
  // line 2 = air date. Not-yet-aired rows are slightly dimmed.
  episodeRow: {
    gap: 2,
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  episodeRowFuture: { opacity: 0.55 },
  episodeLine: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  episodeName: { flex: 1, color: colors.text, fontSize: fontSize.lg },
  episodeRuntime: { color: colors.muted, fontSize: fontSize.lg },
  episodeDate: { color: colors.muted, fontSize: fontSize.sm },
  // Owner 2026-12-29: floating «Наверх» - accent fill, 6 px radius.
  topButton: {
    position: 'absolute',
    right: 16,
    bottom: 24,
    backgroundColor: colors.accent,
    borderRadius: radius.sm,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  topButtonText: {
    color: colors.onAccent,
    fontSize: fontSize.md,
    fontWeight: fontWeight.semibold,
  },
  // Loading skeleton (owner design pass 2026-12-29).
  skeletonWrap: { flex: 1 },
  skeletonBackdrop: {
    height: 240,
    marginHorizontal: 16,
    marginTop: 12,
    borderRadius: radius.lg,
    backgroundColor: colors.surface,
  },
  skeletonLine: { backgroundColor: colors.surface, borderRadius: radius.sm },
  skeletonTitle: { height: 22, width: '62%' },
  skeletonSub: { height: 12, width: '40%' },
  skeletonChips: { flexDirection: 'row', gap: 8, marginVertical: 4 },
  skeletonChip: { width: 72, height: 24, borderRadius: radius.sm, backgroundColor: colors.surface },
  skeletonText: { height: 13, width: '100%' },
  skeletonTextShort: { height: 13, width: '70%' },
});