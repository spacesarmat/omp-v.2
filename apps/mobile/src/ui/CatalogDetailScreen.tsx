/**
 * Catalog detail screen (plan 2026-12-28-catalog-detail Task 3) — the
 * «материал» window opened by tapping a catalog card: TMDB-style description
 * (backdrop, titles, year/date, rating, genres, overview, runtime/seasons,
 * top-10 cast) plus the «Смотреть» action: parsersSearch fan-out over the
 * billing registry -> WatchSheet bottom list -> magnet handoff into the
 * SELECTED TorrServer source (torrentHandoff.addMagnetToSource; the handoff
 * target is the user's LATEST selection — the App-shared selection ref,
 * Greptile PR #92
 * P1 r2 — seeded from persisted state when nothing was chosen this session).
 *
 * Full-screen overlay rendered by CatalogScreen; closed by the header button
 * and the Android hardware back button (BackHandler, registered while mounted).
 * Russian labels are hardcoded (CatalogScreen pattern; i18n not in scope).
 * Fixed user-facing strings only — upstream failure messages are never shown
 * (ADR-023 hygiene, detailWatch.ts).
 *
 * Plan 2026-12-29-mobile-catalog-extension (Task 4) adds: the heart toggle
 * (local favorites, spec §4), the «Трейлер» CTA -> TrailerSheet embed (spec
 * §2), the «Похожее» row (spec §3; taps through the parent onOpenChip stack
 * push) and the AuthModal retry for handoff auth_failed (spec §5, pure
 * decision in services/handoffRetry.ts).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import {
  BackHandler,
  FlatList,
  Image,
  Linking,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import type { SecretStore } from '@omp/torrserver';
import { colors, fontSize, fontWeight, radius } from './tokens';
import { OmpButton } from './components';
import { AuthModal } from './AuthModal';
import { TrailerSheet } from './TrailerSheet';
import { WatchSheet } from './WatchSheet';
import type { Chip } from '../../../client/src/tmdb/catalog';
import type { TmdbClient } from '../../../client/src/tmdb/client';
import { chipRefFromKey, fetchMediaDetail, type MediaDetail } from '../data/tmdb-details';
import type { BillingClient } from '../services/billing';
import type { StorageLike } from '../services/backendAuth';
import { errorTag } from '../services/errorTag';
import {
  getFavorites,
  subscribeFavorites,
  toggleFavorite,
  type FavoriteRecord,
} from '../services/favorites';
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

/** Minimal local-engine selection seam — the shape of app/engine.ts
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
   * TorrServerScreen (services/handoffSelection.ts) — the authoritative
   * handoff target whenever an explicit selection exists. */
  selection: HandoffSelectionRef;
}

type DetailPhase =
  | { name: 'loading' }
  | { name: 'ready'; detail: MediaDetail }
  | { name: 'error' };

type WatchPhase =
  | { name: 'idle' }
  | { name: 'searching' }
  | { name: 'results'; results: TorrentResult[] }
  | { name: 'handingoff'; results: TorrentResult[] };

/** Spec 2026-12-29 §5: the handoff that answered `auth_failed` — the pending
 * magnet + its target source stay held HERE (the detail screen, not the App
 * instance) so the AuthModal submit can re-run exactly one handoff. */
interface AuthPending {
  sourceId: string;
  magnet: string;
  /** Source title for the modal subtitle (discovery lookup, fallback sourceId). */
  serverLabel: string;
  outcome: HandoffOutcome;
  /** Greptile PR #94 P1 (F1): the selection generation the handoff attempt
   *  STARTED with — onAuthSubmit aborts the retry if the selection moved
   *  after the attempt began (isSelectionStale), so the retry can never
   *  dispatch to a server the user already left (CodeRabbit PR #94
   *  follow-up: the value is the attempt-start generation, captured BEFORE
   *  any await — a selection change between dispatch and modal arming must
   *  NOT silently re-target the pending object). */
  generation: number;
}

export function CatalogDetailScreen(props: {
  chip: Chip;
  client: TmdbClient;
  deps: DetailDeps;
  onClose: () => void;
  /** Spec 2026-12-29 §3: «Похожее» tile tap — the parent pushes the chip onto
   * the detail stack (Task 5 wires CatalogScreen). Optional until then; tiles
   * render inert (never dead-pressable) without a handler. */
  onOpenChip?: (chip: Chip) => void;
}) {
  const { chip, client, deps, onClose, onOpenChip } = props;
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
  // Image URLs that failed to load fall back to the empty-image placeholder
  // (CatalogScreen posterBlock pattern).
  const [failedImages, setFailedImages] = useState<ReadonlySet<string>>(new Set());
  // A chip with an unparseable key can never open: close once on mount.
  const closedRef = useRef(false);
  // CodeRabbit PR #92 (Minor): the in-flight handoff's abort controller, so
  // closing/unmounting the overlay invalidates the pending attempt (the
  // service re-checks the token at its final dispatch, after its TLS and
  // credential waits).
  const handoffControllerRef = useRef<AbortController | null>(null);
  // Greptile PR #93 P1 (F2): monotonic attempt counter. Every async state
  // write of an attempt (handoff messages + the finally setWatch) checks
  // ownership first, so a stale attempt — user closed the sheet and started
  // a SECOND handoff — can never clobber the running attempt's state with
  // its captured results/messages.
  const handoffAttemptRef = useRef(0);

  // Plan 2026-12-29 Task 4 (spec §2): the trailer bottom sheet — opened only
  // from the «Трейлер» CTA (hidden when detail.trailerKey is null).
  const [trailerOpen, setTrailerOpen] = useState(false);
  // Plan 2026-12-29 Task 4 (spec §4): favorites key set — re-rendered on every
  // toggle so the header heart reflects the local store (offline, no TMDB).
  const [favoriteKeys, setFavoriteKeys] = useState<ReadonlySet<string>>(
    () => new Set(getFavorites().map((fav) => fav.key)),
  );
  // Spec §5: the pending handoff held while the AuthModal collects credentials
  // (null = modal closed). The modal renders INSIDE this detail (builder
  // ruling: excludes the navigate('home') side effect of the App instance).
  const [authPending, setAuthPending] = useState<AuthPending | null>(null);
  // Greptile PR #94 P1 (F2): mirror of authPending — onAuthSubmit holds the
  // pending across its awaits, so cancel (onCancel) and unmount clear the ref
  // too; the callback re-checks identity after the save resolves and never
  // starts a cancelled retry.
  const authPendingRef = useRef<AuthPending | null>(null);
  // Spec §5: single-use retry guard — the re-run fires exactly once per
  // auth failure (armed fresh when the modal opens for a new failure).
  const retryGuardRef = useRef<RetryGuard | null>(null);

  useEffect(() => {
    return subscribeFavorites(() => {
      setFavoriteKeys(new Set(getFavorites().map((fav) => fav.key)));
    });
  }, []);

  useEffect(
    () => () => {
      // Greptile PR #94 P1 (F2): unmount disarms the pending auth retry too —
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

  useEffect(() => {
    if (ref === null) {
      if (!closedRef.current) {
        closedRef.current = true;
        onClose();
      }
      return;
    }
    // Hardware back closes ONLY this window while it is mounted; while the
    // watch sheet is open it closes the sheet FIRST (one step per press).
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      // CodeRabbit PR #94 F-C: with the AuthModal visible, Back dismisses the
      // modal ALONE (the same cancellation as its Cancel button) — it must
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
        // as the sheet's onClose — closing the sheet with Back while a
        // handoff is in flight invalidates the pending attempt through its
        // controller, so the torrent can never dispatch after the user
        // closed the sheet. `watch` is a dep so the handler always reads the
        // LATEST phase (results -> handingoff keeps sheetOpen true).
        if (watch.name === 'handingoff') {
          handoffControllerRef.current?.abort();
          // CodeRabbit PR #93 (round 2): dismissal also CLAIMS the next
          // generation — abort alone does not invalidate ownership, so a stale
          // attempt settling while the user already started a fresh SEARCH
          // ('searching') would still pass ownsAttempt() and clobber it. The
          // generation bump makes ownsAttempt() false for ALL its later
          // writes, including finally and outcome/catch messages.
          ++handoffAttemptRef.current;
        }
        setWatch({ name: 'idle' });
        return true;
      }
      onClose();
      return true;
    });
    return () => sub.remove();
    // CodeRabbit PR #94 F-C: authPending is a dep so the Back handler always
    // reads the LATEST modal state (one dep per state the handler branches on).
  }, [ref, onClose, sheetOpen, watch, trailerOpen, authPending]);

  const load = useCallback(async () => {
    if (ref === null) return;
    setPhase({ name: 'loading' });
    try {
      const detail = await fetchMediaDetail(client, ref.kind, ref.id);
      setPhase({ name: 'ready', detail });
    } catch {
      setPhase({ name: 'error' });
    }
  }, [client, ref]);

  useEffect(() => {
    void load();
  }, [load]);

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
    // every parser disabled/invalid) never starts the search — show the setup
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

  /** Spec §5 (builder ruling): the source title for the AuthModal subtitle —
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
    // cancellation token per attempt — the unmount cleanup aborts it when the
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
      if (outcome.status === 'auth_failed') {
        // Spec §5: hold the pending magnet + target and open the AuthModal;
        // arm a fresh single-use guard for this failure.
        const serverLabel = await sourceTitle(params.sourceId);
        if (ownsAttempt()) {
          retryGuardRef.current = createRetryGuard();
          // Greptile PR #94 P1 (F1) + CodeRabbit PR #94 follow-up: carry the
          // generation this attempt STARTED with (startedGeneration above),
          // NOT the value read after `await sourceTitle` — a selection change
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

  /** Spec §5: AuthModal submit — credentials through saveCredentialsAndRetry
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
      // pending (ref cleared) — the retry must NOT start.
      if (authPendingRef.current !== pending) return false;
      // Greptile PR #94 P1 (F1): the selection generation moved while the
      // modal was open — the pending sourceId targets a stale server; disarm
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

  /** Spec §4: heart toggle — the record carries display fields next to the
   * key so the «Моё» tab paints offline (Task 1 FavoriteRecord shape). */
  function onToggleFavorite(detail: MediaDetail): void {
    const record: FavoriteRecord = {
      key: chip.key,
      kind: detail.kind,
      id: detail.id,
      title: detail.title,
      poster: detail.poster,
      year: detail.year,
      rating: detail.rating,
    };
    toggleFavorite(record);
  }

  function imageBlock(url: string | null, style: object): ReactElement {
    if (url !== null && !failedImages.has(url)) {
      return (
        <Image
          source={{ uri: url }}
          style={style}
          resizeMode="cover"
          onError={() =>
            setFailedImages((prev) => {
              const next = new Set(prev);
              next.add(url);
              return next;
            })
          }
        />
      );
    }
    return <View style={[StyleSheet.flatten(style), styles.imageFallback]} />;
  }

  if (ref === null) {
    return <View style={styles.container} />;
  }

  const detail = phase.name === 'ready' ? phase.detail : null;
  const isFavorite = favoriteKeys.has(chip.key);
  // Spec §2: the trailer key for the sheet + Linking fallback (narrowed once
  // here; the CTA below stays hidden while null).
  const trailerKey = detail !== null ? detail.trailerKey : null;

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Pressable
          onPress={onClose}
          hitSlop={8}
          style={({ pressed }) => [styles.backPill, pressed ? { opacity: 0.85 } : null]}
        >
          <Text style={styles.back}>← Каталог</Text>
        </Pressable>
        <Text style={styles.headerTitle} numberOfLines={1}>
          {chip.title}
        </Text>
        {/* Plan 2026-12-29 (spec §4): heart toggle — accent fill when the
            chip key is in the local favorites set; a11y role + label per the
            builder ruling (no icon library, pure RN view). */}
        {detail !== null ? (
          <Pressable
            onPress={() => onToggleFavorite(detail)}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={isFavorite ? 'Убрать из избранного' : 'В избранное'}
            accessibilityState={{ checked: isFavorite }}
            style={({ pressed }) => [styles.heartPill, pressed ? { opacity: 0.85 } : null]}
          >
            <Text style={[styles.heartGlyph, isFavorite ? styles.heartActive : null]}>
              ♥
            </Text>
          </Pressable>
        ) : null}
      </View>

      {phase.name === 'loading' ? (
        <View style={styles.center}>
          <Text style={styles.muted}>Загрузка…</Text>
        </View>
      ) : phase.name === 'error' ? (
        <View style={styles.center}>
          <Text style={styles.muted}>Не удалось загрузить описание</Text>
          <View style={styles.retryWrap}>
            <OmpButton label="Повторить" padHorizontal={24} onPress={() => void load()} />
          </View>
        </View>
      ) : detail !== null ? (
        <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent}>
          {/* Redesign (brief Task 4): backdrop dims into the content via a
              plain overlay View on its lower half — no LinearGradient dep. */}
          <View style={styles.backdropWrap}>
            {imageBlock(detail.backdrop, styles.backdrop)}
            <View style={styles.backdropDim} />
          </View>
          <View style={styles.body}>
            <Text style={styles.title}>{detail.title}</Text>
            {detail.originalTitle !== detail.title ? (
              <Text style={styles.original}>{detail.originalTitle}</Text>
            ) : null}
            {/* Meta chips in ONE row (surface pills): ★rating · year ·
                runtime · seasons · genres; horizontal scroll when wide. */}
            <ScrollView
              horizontal
              style={styles.metaScroll}
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.metaRow}
            >
              {detail.rating !== '' ? (
                <View style={styles.metaChip}>
                  <Text style={styles.metaChipAccent}>★ {detail.rating}</Text>
                </View>
              ) : null}
              {detail.year !== '' ? (
                <View style={styles.metaChip}>
                  <Text style={styles.metaChipText}>{detail.year}</Text>
                </View>
              ) : null}
              {detail.runtime !== '' ? (
                <View style={styles.metaChip}>
                  <Text style={styles.metaChipText}>{detail.runtime}</Text>
                </View>
              ) : null}
              {detail.seasons !== '' ? (
                <View style={styles.metaChip}>
                  <Text style={styles.metaChipText}>{detail.seasons}</Text>
                </View>
              ) : null}
              {detail.genres.length > 0 ? (
                <View style={styles.metaChip}>
                  <Text style={styles.metaChipText}>{detail.genres.join(' · ')}</Text>
                </View>
              ) : null}
            </ScrollView>
            {detail.overview !== '' ? (
              <Text style={styles.overview}>{detail.overview}</Text>
            ) : (
              <Text style={styles.muted}>Описание отсутствует</Text>
            )}

            {detail.cast.length > 0 ? (
              <View style={styles.castWrap}>
                <Text style={styles.sectionLabel}>В ролях</Text>
                <FlatList
                  horizontal
                  data={detail.cast}
                  keyExtractor={(member) => member.name}
                  renderItem={({ item: member }) => (
                    // Redesign (brief Task 4): round 64×64 avatar (borderRadius
                    // 32), name under it numberOfLines 1 (mockup; the character
                    // line was dropped).
                    <View style={styles.castItem}>
                      {imageBlock(member.photo, styles.castAvatar)}
                      <Text style={styles.castName} numberOfLines={1}>
                        {member.name}
                      </Text>
                    </View>
                  )}
                />
              </View>
            ) : null}

            {detail.similar.length > 0 ? (
              <View style={styles.similarWrap}>
                {/* Plan 2026-12-29 (spec §3): «Похожее» row — tiles tap
                    through the parent's onOpenChip (detail stack, Task 5);
                    without a handler the tiles render inert (no dead taps). */}
                <Text style={styles.sectionLabel}>Похожее</Text>
                <FlatList
                  horizontal
                  data={detail.similar}
                  keyExtractor={(item) => item.key}
                  renderItem={({ item }) => {
                    const tile = (
                      <View style={styles.similarItem}>
                        {imageBlock(item.poster, styles.similarPoster)}
                        <Text style={styles.similarTitle} numberOfLines={2}>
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

            <View style={styles.watchWrap}>
              {/* Plan 2026-12-29 (spec §2): the trailer CTA shows ONLY when a
                  YouTube trailer exists (trailerKey !== null) and opens the
                  embedded TrailerSheet below. */}
              {trailerKey !== null ? (
                <OmpButton
                  label="Трейлер"
                  radiusOverride={radius.pill}
                  onPress={() => setTrailerOpen(true)}
                />
              ) : null}
              {/* Redesign (brief Task 4): the accent pill CTA opens the
                  WatchSheet; results no longer render inline. */}
              <OmpButton
                label={watch.name === 'searching' ? 'Ищу…' : '▶ Смотреть'}
                radiusOverride={radius.pill}
                onPress={() => void onSearch()}
              />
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
          </View>
        </ScrollView>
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
              // rule as the hardware-Back path — the dismissed attempt's
              // ownsAttempt() is false for all its later writes even if a
              // fresh SEARCH has already started.
              ++handoffAttemptRef.current;
            }
            setWatch({ name: 'idle' });
          }}
          onPick={(result) => void onHandoff(result)}
          busy={watch.name === 'handingoff'}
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
      {/* Spec §5: AuthModal for handoff auth_failed — rendered INSIDE this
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
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bg },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  back: { color: colors.accent, fontSize: fontSize.lg, fontWeight: fontWeight.medium },
  // Redesign (brief Task 4): «← Каталог» as a frosted surface pill.
  backPill: {
    backgroundColor: colors.surface,
    borderRadius: radius.pill,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  headerTitle: { flex: 1, color: colors.text, fontSize: fontSize.xxl, fontWeight: fontWeight.semibold },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 24 },
  scroll: { flex: 1 },
  // Plan 2026-12-28 (device smoke): the HomeScreen bottom bar is 64 px tall
  // at the screen bottom and renders ABOVE this overlay; without the padding
  // the «Смотреть» action lands in the bar/gesture overlap zone where taps
  // are ambiguous (tab buttons consume them). 260 px is the device-smoke
  // verified clearance over the 64 px bar plus the Android gesture area —
  // keep the value; do not shrink it.
  scrollContent: { paddingBottom: 260 },
  backdrop: { width: '100%', height: 200 },
  // Gradient-to-content dimming without LinearGradient: a plain overlay View
  // over the backdrop's lower half (brief-verbatim rgba value).
  backdropWrap: { width: '100%', height: 200 },
  backdropDim: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    height: 100,
    backgroundColor: 'rgba(0, 0, 0, 0.45)',
  },
  imageFallback: { backgroundColor: colors.surface },
  body: { paddingHorizontal: 16, paddingTop: 12, gap: 8 },
  title: { color: colors.text, fontSize: fontSize.title, fontWeight: fontWeight.bold },
  original: { color: colors.muted, fontSize: fontSize.lg },
  metaScroll: { flexGrow: 0, marginVertical: 2 },
  metaRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  metaChip: {
    backgroundColor: colors.surface,
    borderRadius: radius.pill,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  metaChipText: { color: colors.muted, fontSize: fontSize.sm },
  metaChipAccent: {
    color: colors.accent,
    fontSize: fontSize.sm,
    fontWeight: fontWeight.semibold,
  },
  overview: { color: colors.text, fontSize: fontSize.lg, lineHeight: 19 },
  muted: { color: colors.muted, fontSize: fontSize.lg },
  castWrap: { marginTop: 8, gap: 6 },
  sectionLabel: { color: colors.text, fontSize: fontSize.xl, fontWeight: fontWeight.semibold },
  castItem: { width: 64, marginRight: 10, gap: 4, alignItems: 'center' },
  // Round avatars (brief Task 4): 64×64, borderRadius 32.
  castAvatar: { width: 64, height: 64, borderRadius: 32 },
  castName: { color: colors.text, fontSize: fontSize.sm, textAlign: 'center' },
  watchWrap: { marginTop: 16, gap: 8 },
  watchError: { color: colors.muted, fontSize: fontSize.lg },
  watchOk: { color: colors.ok, fontSize: fontSize.lg, fontWeight: fontWeight.medium },
  retryWrap: { marginTop: 12 },
  // Plan 2026-12-29 (spec §4): heart toggle — surface pill like «← Каталог»,
  // muted glyph idle / accent fill active (tokens only, no icon library).
  heartPill: {
    backgroundColor: colors.surface,
    borderRadius: radius.pill,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  heartGlyph: { color: colors.muted, fontSize: fontSize.xl },
  heartActive: { color: colors.accent },
  // Plan 2026-12-29 (spec §3): «Похожее» row tiles (poster + title, cap 10
  // from mapSimilarChips).
  similarWrap: { marginTop: 8, gap: 6 },
  similarItem: { width: 64, marginRight: 10, gap: 4, alignItems: 'center' },
  similarPoster: { width: 64, height: 96, borderRadius: radius.md },
  similarTitle: { color: colors.text, fontSize: fontSize.sm, textAlign: 'center' },
});