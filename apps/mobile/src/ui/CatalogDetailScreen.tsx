/**
 * Catalog detail screen (plan 2026-12-28-catalog-detail Task 3) — the
 * «материал» window opened by tapping a catalog card: TMDB-style description
 * (backdrop, titles, year/date, rating, genres, overview, runtime/seasons,
 * top-10 cast) plus the «Смотреть» action: parsersSearch fan-out over the
 * billing registry -> inline torrent list -> magnet handoff into the SELECTED
 * TorrServer source (torrentHandoff.addMagnetToSource; the handoff target is
 * the user's LATEST selection — the App-shared selection ref, Greptile PR #92
 * P1 r2 — seeded from persisted state when nothing was chosen this session).
 *
 * Full-screen overlay rendered by CatalogScreen; closed by the header button
 * and the Android hardware back button (BackHandler, registered while mounted).
 * Russian labels are hardcoded (CatalogScreen pattern; i18n not in scope).
 * Fixed user-facing strings only — upstream failure messages are never shown
 * (ADR-023 hygiene, detailWatch.ts).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import {
  BackHandler,
  FlatList,
  Image,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import type { SecretStore } from '@omp/torrserver';
import { colors, fontSize, fontWeight, radius } from './tokens';
import { OmpButton } from './components';
import type { Chip } from '../../../client/src/tmdb/catalog';
import type { TmdbClient } from '../../../client/src/tmdb/client';
import { chipRefFromKey, fetchMediaDetail, type MediaDetail } from '../data/tmdb-details';
import type { BillingClient } from '../services/billing';
import type { StorageLike } from '../services/backendAuth';
import type { MobileDiscovery } from '../services/torrserverDiscovery';
import {
  defaultSortKey,
  isValidParserBaseUrl,
  searchParsers,
  sortResults,
  type TorrentResult,
} from '../services/parsersSearch';
import { addMagnetToSource, type HandoffCancellation } from '../services/torrentHandoff';
import {
  emptySearchMessage,
  handoffOutcomeMessage,
  noParsersSearchMessage,
  RESULT_RENDER_CAP,
  visibleResults,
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

export function CatalogDetailScreen(props: {
  chip: Chip;
  client: TmdbClient;
  deps: DetailDeps;
  onClose: () => void;
}) {
  const { chip, client, deps, onClose } = props;
  const [phase, setPhase] = useState<DetailPhase>({ name: 'loading' });
  const [watch, setWatch] = useState<WatchPhase>({ name: 'idle' });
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

  useEffect(() => () => handoffControllerRef.current?.abort(), []);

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
    // Hardware back closes ONLY this window while it is mounted.
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      onClose();
      return true;
    });
    return () => sub.remove();
  }, [ref, onClose]);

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

  async function onHandoff(result: TorrentResult): Promise<void> {
    if (result.magnet === null || watch.name === 'handingoff') return;
    const results = watch.name === 'results' ? watch.results : [];
    setWatch({ name: 'handingoff', results });
    setHandoffMessage('');
    // CodeRabbit PR #92 (Minor): one cancellation token per attempt — the
    // unmount cleanup above aborts it when the overlay closes, and the
    // predicate also fires when the user's selection changes mid-flight (the
    // target was resolved once at attempt start). addMagnetToSource honors it
    // at its final dispatch, after the TLS/credential waits inside the
    // service, so a superseded attempt never reaches the old source.
    // CodeRabbit PR #92 follow-up (sticky invalidation): the selection check
    // compares the GENERATION captured at attempt start, not the selection
    // VALUE — an SSID auto-switch moving the target A -> B -> A during the
    // pending TLS wait returns to the starting value, which the old value
    // comparison read as "unchanged" and dispatched anyway.
    const controller = new AbortController();
    handoffControllerRef.current = controller;
    const startedGeneration = deps.selection.generation;
    const cancellation: HandoffCancellation = {
      isCancelled: () =>
        controller.signal.aborted || isSelectionStale(deps.selection, startedGeneration),
    };
    try {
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
      const [storage, secrets] = await Promise.all([deps.ensureStorage(), deps.ensureSecrets()]);
      const { createTrustFlowPlatform } = await import('../platform/trustFlowPlatform');
      const platform = createTrustFlowPlatform(secrets);
      const outcome = await addMagnetToSource(
        { storage, secrets, platform },
        target.sourceId,
        result.magnet,
        undefined,
        cancellation,
      );
      setHandoffMessage(handoffOutcomeMessage(outcome));
    } catch {
      // Fixed string only (ADR-023): the thrown message is never shown.
      setHandoffMessage('Не удалось добавить раздачу');
    } finally {
      setWatch({ name: 'results', results });
    }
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

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Pressable onPress={onClose} hitSlop={8}>
          <Text style={styles.back}>← Каталог</Text>
        </Pressable>
        <Text style={styles.headerTitle} numberOfLines={1}>
          {chip.title}
        </Text>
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
          {imageBlock(detail.backdrop, styles.backdrop)}
          <View style={styles.body}>
            <Text style={styles.title}>{detail.title}</Text>
            {detail.originalTitle !== detail.title ? (
              <Text style={styles.original}>{detail.originalTitle}</Text>
            ) : null}
            <View style={styles.metaRow}>
              <Text style={styles.meta}>
                {[detail.year, detail.runtime, detail.seasons]
                  .filter((part) => part !== '')
                  .join(' · ')}
              </Text>
              {detail.rating !== '' ? (
                <Text style={styles.rating}>★ {detail.rating}</Text>
              ) : null}
            </View>
            {detail.genres.length > 0 ? (
              <Text style={styles.genres}>{detail.genres.join(' · ')}</Text>
            ) : null}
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
                    <View style={styles.castItem}>
                      {imageBlock(member.photo, styles.castPhoto)}
                      <Text style={styles.castName} numberOfLines={2}>
                        {member.name}
                      </Text>
                      {member.character !== null ? (
                        <Text style={styles.castCharacter} numberOfLines={1}>
                          {member.character}
                        </Text>
                      ) : null}
                    </View>
                  )}
                />
              </View>
            ) : null}

            <View style={styles.watchWrap}>
              <OmpButton
                label={watch.name === 'searching' ? 'Ищу…' : 'Смотреть'}
                onPress={() => void onSearch()}
              />
              {watchError !== '' ? <Text style={styles.watchError}>{watchError}</Text> : null}
              {handoffMessage !== '' ? (
                <Text
                  style={
                    handoffMessage === 'Добавлено в TorrServer'
                      ? styles.watchOk
                      : styles.watchError
                  }
                >
                  {handoffMessage}
                </Text>
              ) : null}
              {watch.name === 'results' || watch.name === 'handingoff' ? (
                <View style={styles.resultsWrap}>
                  {/* Greptile PR #92 P2: cap the mounted rows (the combined
                      list can reach 200 per parser); «показать ещё» raises the
                      cap — off-screen rows stay unmounted. */}
                  {visibleResults(watch.results, resultsShown).map((result) => {
                    const disabled = result.magnet === null || watch.name === 'handingoff';
                    return (
                      <Pressable
                        key={result.id}
                        onPress={() => void onHandoff(result)}
                        disabled={disabled}
                        style={({ pressed }) => [
                          styles.resultRow,
                          disabled ? styles.resultDisabled : null,
                          pressed ? { opacity: 0.85 } : null,
                        ]}
                      >
                        <Text style={styles.resultTitle} numberOfLines={2}>
                          {result.title}
                        </Text>
                        <Text style={styles.resultMeta} numberOfLines={1}>
                          {[
                            result.sizeLabel,
                            result.seeds !== null ? 'сиды: ' + String(result.seeds) : null,
                            result.parserName,
                          ]
                            .filter((part) => part !== null)
                            .join(' · ')}
                        </Text>
                      </Pressable>
                    );
                  })}
                  {watch.name === 'results' && watch.results.length > resultsShown ? (
                    <OmpButton
                      label={`Показать ещё (${String(watch.results.length - resultsShown)})`}
                      padHorizontal={16}
                      onPress={() => setResultsShown((shown) => shown + RESULT_RENDER_CAP)}
                    />
                  ) : null}
                </View>
              ) : null}
              {watch.name === 'handingoff' ? (
                <Text style={styles.muted}>Добавляю…</Text>
              ) : null}
            </View>
          </View>
        </ScrollView>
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
  headerTitle: { flex: 1, color: colors.text, fontSize: fontSize.xxl, fontWeight: fontWeight.semibold },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 24 },
  scroll: { flex: 1 },
  // Plan 2026-12-28 (device smoke): the HomeScreen bottom bar renders ABOVE
  // this overlay and covers the bottom ~203 px; without the padding the
  // «Смотреть» action lands in the overlap zone where taps are ambiguous
  // (tab buttons consume them). 260 keeps the last content above the bar.
  scrollContent: { paddingBottom: 260 },
  backdrop: { width: '100%', height: 200 },
  imageFallback: { backgroundColor: colors.surface },
  body: { paddingHorizontal: 16, paddingTop: 12, gap: 8 },
  title: { color: colors.text, fontSize: fontSize.title, fontWeight: fontWeight.bold },
  original: { color: colors.muted, fontSize: fontSize.lg },
  metaRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  meta: { color: colors.muted, fontSize: fontSize.lg },
  rating: { color: colors.accent, fontSize: fontSize.lg, fontWeight: fontWeight.semibold },
  genres: { color: colors.muted, fontSize: fontSize.base },
  overview: { color: colors.text, fontSize: fontSize.lg, lineHeight: 19 },
  muted: { color: colors.muted, fontSize: fontSize.lg },
  castWrap: { marginTop: 8, gap: 6 },
  sectionLabel: { color: colors.text, fontSize: fontSize.xl, fontWeight: fontWeight.semibold },
  castItem: { width: 88, marginRight: 10, gap: 4 },
  castPhoto: { width: 88, height: 132, borderRadius: radius.md },
  castName: { color: colors.text, fontSize: fontSize.sm },
  castCharacter: { color: colors.muted, fontSize: fontSize.xs },
  watchWrap: { marginTop: 16, gap: 8 },
  watchError: { color: colors.muted, fontSize: fontSize.lg },
  watchOk: { color: colors.ok, fontSize: fontSize.lg, fontWeight: fontWeight.medium },
  resultsWrap: { gap: 8 },
  resultRow: {
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 4,
  },
  resultDisabled: { opacity: 0.5 },
  resultTitle: { color: colors.text, fontSize: fontSize.base },
  resultMeta: { color: colors.muted, fontSize: fontSize.sm },
  retryWrap: { marginTop: 12 },
});