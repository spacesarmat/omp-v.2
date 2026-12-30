/**
 * Collection screen (owner 2026-12-30: «коллекции» как на TMDB): opened from
 * the collection block on a movie detail card. Full-screen overlay layer like
 * PersonDetailScreen - loads /collection/{id} (data/tmdb-collection.ts),
 * shows the blurred collection backdrop (CinematicBackdrop), overview and the
 * «Фильмы» list with «По дате / По рейтингу» chips (date = oldest première
 * first) and an «Ожидается» badge on not-yet-released parts. A part row taps
 * through the parent's onOpenChip (detail stack push; Back returns to the
 * collection).
 *
 * Hardware Back closes only this layer (the parent catalog-stack pops one
 * entry). Fixed-RU strings only - upstream failure messages are never shown
 * (ADR-023 hygiene).
 */
import { useCallback, useEffect, useState } from 'react';
import {
  Animated,
  BackHandler,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { colors, fontSize, fontWeight, radius } from './tokens';
import { OmpButton, OmpImage } from './components';
import { CinematicBackdrop } from './CinematicBackdrop';
import { useSwipeBack } from './use-swipe-back';
import type { Chip } from '../../../client/src/tmdb/catalog';
import { isTmdbNetworkError } from '../data/tmdb-network';
import { OfflineNotice } from './OfflineNotice';
import type { TmdbClient } from '../../../client/src/tmdb/client';
import {
  fetchCollection,
  sortCollectionParts,
  type CollectionDetail,
  type CollectionSort,
} from '../data/tmdb-collection';
import { isFutureAirDate, type DetailCollection } from '../data/tmdb-details';

type CollectionPhase =
  | { name: 'loading' }
  | { name: 'ready'; detail: CollectionDetail; stale: boolean }
  | { name: 'error'; offline: boolean };

/** Same overview collapse rule as CatalogDetailScreen: shorter texts never
 * show the «Ещё» link. */
const OVERVIEW_COLLAPSE_CHARS = 220;
const OVERVIEW_COLLAPSED_LINES = 4;

/** Sort chips in display order. */
const PART_SORTS: ReadonlyArray<{ key: CollectionSort; label: string }> = [
  { key: 'date', label: 'По дате' },
  { key: 'rating', label: 'По рейтингу' },
];

export function CollectionScreen(props: {
  collection: DetailCollection;
  client: TmdbClient;
  onClose: () => void;
  /** Part row tap - parent pushes the chip onto the detail stack. Rows render
   * inert (never dead-pressable) without a handler. */
  onOpenChip?: (chip: Chip) => void;
  /** False for a covered layer: hardware Back belongs to the top layer only. */
  active?: boolean;
  /** Called once when the close animation starts (overlay stack guard). */
  onCloseStart?: () => void;
}) {
  const { collection, client, onClose, onOpenChip, active = true, onCloseStart } = props;
  const [phase, setPhase] = useState<CollectionPhase>({ name: 'loading' });
  const [overviewExpanded, setOverviewExpanded] = useState(false);
  const [sortMode, setSortMode] = useState<CollectionSort>('date');
  // Owner 2026-12-30: въезд/выезд слоя, свайп вправо и «Назад» - общий хук
  // useSwipeBack (как у карточки материала и человека).
  const { animatedStyle, panHandlers, close, onLayerLayout } = useSwipeBack({
    onClose,
    onCloseStart,
  });

  useEffect(() => {
    if (!active) {
      return undefined;
    }
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      close();
      return true;
    });
    return () => sub.remove();
  }, [close, active]);

  const load = useCallback(async () => {
    setPhase({ name: 'loading' });
    try {
      const { detail, stale } = await fetchCollection(client, collection.id);
      setPhase({ name: 'ready', detail, stale });
    } catch (error) {
      setPhase({ name: 'error', offline: isTmdbNetworkError(error) });
    }
  }, [client, collection.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const detail = phase.name === 'ready' ? phase.detail : null;
  // The same image is the crisp hero card and the blurred full-screen
  // backdrop; the collection poster fills in while the body loads.
  const heroImage =
    detail !== null ? (detail.backdrop ?? detail.poster) : collection.poster;
  const sortedParts = detail !== null ? sortCollectionParts(detail.parts, sortMode) : [];

  return (
    <Animated.View
      style={[styles.container, animatedStyle]}
      {...panHandlers}
      onLayout={onLayerLayout}
      onAccessibilityEscape={close}
    >
      <OfflineNotice visible={phase.name === 'ready' && phase.stale} floating />
      <CinematicBackdrop
        posterUri={heroImage}
        blurRadius={40}
        overlayOpacity={0.58}
        transitionDuration={400}
        ambientGlow
      >
        {phase.name === 'loading' ? (
          <View style={styles.center}>
            <Text style={styles.muted}>Загрузка…</Text>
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
            style={styles.scroll}
            contentContainerStyle={styles.scrollContent}
            showsVerticalScrollIndicator={false}
          >
            <View style={styles.heroWrap}>
              <OmpImage uri={heroImage} style={styles.hero} />
              <Text style={styles.heroTitle} numberOfLines={2}>
                {detail.name}
              </Text>
            </View>
            <View style={styles.body}>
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
              ) : null}
              {detail.parts.length > 0 ? (
                <View style={styles.partsWrap}>
                  <Text style={styles.sectionLabel}>Фильмы</Text>
                  {detail.parts.length > 1 ? (
                    <View style={styles.sortChips}>
                      {PART_SORTS.map((option) => {
                        const active = sortMode === option.key;
                        return (
                          <Pressable
                            key={option.key}
                            onPress={() => setSortMode(option.key)}
                            accessibilityRole="button"
                            accessibilityState={{ selected: active }}
                            style={[styles.sortChip, active ? styles.sortChipOn : null]}
                          >
                            <Text style={[styles.sortChipText, active ? styles.sortChipTextOn : null]}>
                              {option.label}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  ) : null}
                  {sortedParts.map((part) => {
                    const expected = isFutureAirDate(part.rawDate);
                    const row = (
                      <View style={styles.partRow}>
                        <OmpImage uri={part.poster} style={styles.partPoster} />
                        <View style={styles.partInfo}>
                          <Text style={styles.partTitle} numberOfLines={2}>
                            {part.title}
                          </Text>
                          <View style={styles.partMetaRow}>
                            {part.year !== '' ? (
                              <Text style={styles.partMeta}>{part.year}</Text>
                            ) : null}
                            {part.rating !== '' ? (
                              <Text style={styles.partRating}>★ {part.rating}</Text>
                            ) : null}
                            {expected ? (
                              <Text style={styles.partFuture}>Ожидается</Text>
                            ) : null}
                          </View>
                        </View>
                      </View>
                    );
                    if (onOpenChip === undefined) return <View key={part.key}>{row}</View>;
                    return (
                      <Pressable
                        key={part.key}
                        onPress={() => onOpenChip(part)}
                        accessibilityRole="button"
                        accessibilityLabel={part.title}
                        style={({ pressed }) => (pressed ? { opacity: 0.85 } : null)}
                      >
                        {row}
                      </Pressable>
                    );
                  })}
                </View>
              ) : (
                <Text style={styles.muted}>Фильмов нет</Text>
              )}
            </View>
          </ScrollView>
        ) : null}
      </CinematicBackdrop>
    </Animated.View>
  );
}

/** Crisp hero card height (the same image feeds the blurred backdrop). */
const HERO_HEIGHT = 220;

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.bg,
    // Owner 2026-12-29: тень у левого края видна, пока слой уезжает вправо.
    elevation: 8,
    shadowColor: colors.bg,
    shadowOffset: { width: -4, height: 0 },
    shadowOpacity: 0.35,
    shadowRadius: 12,
  },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 24 },
  scroll: { flex: 1 },
  // Owner 2026-12-30: bottom inset clears the bottom bar / gesture area so
  // the last movie row never touches the screen edge.
  scrollContent: { paddingBottom: 260 },
  // Same inset crisp poster card as the detail screen's main poster.
  heroWrap: {
    height: HERO_HEIGHT,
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
  hero: { width: '100%', height: HERO_HEIGHT },
  heroTitle: {
    position: 'absolute',
    left: 16,
    right: 16,
    bottom: 12,
    color: colors.text,
    fontSize: fontSize.title,
    fontWeight: fontWeight.bold,
    textShadowColor: colors.bg,
    textShadowOffset: { width: 0, height: 2 },
    textShadowRadius: 12,
  },
  body: { paddingHorizontal: 16, paddingTop: 12, gap: 8 },
  overview: { color: colors.text, fontSize: fontSize.xl, lineHeight: 21 },
  moreLinkWrap: { alignSelf: 'flex-start', marginTop: -4 },
  moreLink: { color: colors.accent, fontSize: fontSize.lg, fontWeight: fontWeight.medium },
  muted: { color: colors.muted, fontSize: fontSize.lg },
  retryWrap: { marginTop: 12 },
  partsWrap: { marginTop: 8, gap: 8 },
  sectionLabel: { color: colors.text, fontSize: fontSize.xl, fontWeight: fontWeight.semibold },
  // Сортировка частей: чипы 6 px, как чипы сезонов и фильмографии.
  sortChips: { flexDirection: 'row', gap: 8 },
  sortChip: {
    backgroundColor: colors.surface,
    borderRadius: radius.sm,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  sortChipOn: { backgroundColor: colors.accent },
  sortChipText: { color: colors.muted, fontSize: fontSize.md },
  sortChipTextOn: { color: colors.onAccent, fontWeight: fontWeight.semibold },
  partRow: {
    flexDirection: 'row',
    gap: 12,
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    padding: 8,
    alignItems: 'center',
  },
  partPoster: { width: 64, height: 96, borderRadius: radius.sm },
  partInfo: { flex: 1, gap: 6 },
  partTitle: { color: colors.text, fontSize: fontSize.xl, fontWeight: fontWeight.semibold },
  partMetaRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  partMeta: { color: colors.muted, fontSize: fontSize.lg },
  partRating: { color: colors.accent, fontSize: fontSize.lg, fontWeight: fontWeight.semibold },
  partFuture: { color: colors.text, fontSize: fontSize.md, fontWeight: fontWeight.semibold },
});
