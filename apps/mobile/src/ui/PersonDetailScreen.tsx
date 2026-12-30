/**
 * Person detail screen (plan 2026-12-29-mobile-catalog-extension Task 5,
 * spec §1): the «Люди» tile tap / «В ролях» tap opens this full-screen
 * overlay - TMDB /person/{id} mapped by data/tmdb-person.ts (name, photo,
 * biography, facts, filmography). Filmography rows tap through the parent's
 * onOpenChip (detail stack push, catalog-stack helper); without a handler they
 * render inert (never dead-pressable).
 *
 * Owner 2026-12-30: оформление как у карточки материала - кинематографический
 * фон из фото (CinematicBackdrop), шапки нет, чёткое фото слева с отступом от
 * краёв и лёгкой тенью, имя поверх фото, справа факты; свайп вправо
 * закрывает слой. Блок «Известно по» убран (owner 2026-12-30): он дублировал
 * верх «Фильмографии», где уже есть постеры, названия и роли.
 *
 * Hardware Back closes only this layer (the parent catalog-stack pops one
 * entry). Fixed-RU strings only - upstream failure messages are never shown
 * (ADR-023 hygiene).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { fetchPersonDetail, type PersonDetail, type PersonInfo } from '../data/tmdb-person';
import type { PersonCard } from '../data/tmdb-people';

type PersonPhase =
  | { name: 'loading' }
  | { name: 'ready'; detail: PersonDetail; stale: boolean }
  | { name: 'error'; offline: boolean };

const PERSON_KEY_PREFIX = 'person:';

/** Biography collapse rule (same 220-char / 4-line rule as the overview). */
const BIOGRAPHY_COLLAPSE_CHARS = 220;
const BIOGRAPHY_COLLAPSED_LINES = 4;

/** Filmography preview: first N rows before the «Показать все» link. */
const FILMO_PREVIEW_ROWS = 12;

type FilmKind = 'all' | 'movie' | 'tv';

/** Filmography filter chips in display order. */
const FILM_FILTERS: ReadonlyArray<{ key: FilmKind; label: string }> = [
  { key: 'all', label: 'Все' },
  { key: 'movie', label: 'Фильмы' },
  { key: 'tv', label: 'Сериалы' },
];

/** Person id from the PersonCard key ('person:<id>'); null when unparseable. */
function personIdFromKey(key: string): number | null {
  if (!key.startsWith(PERSON_KEY_PREFIX)) return null;
  const id = Number.parseInt(key.slice(PERSON_KEY_PREFIX.length), 10);
  return Number.isFinite(id) ? id : null;
}

export function PersonDetailScreen(props: {
  person: PersonCard;
  client: TmdbClient;
  onClose: () => void;
  /** Filmography row tap - the parent pushes the chip onto the detail stack
   * (catalog-stack pushChip). Optional; rows render inert without a handler. */
  onOpenChip?: (chip: Chip) => void;
  /** False for a covered layer: hardware Back belongs to the top layer only. */
  active?: boolean;
  /** Called once when the close animation starts (overlay stack guard). */
  onCloseStart?: () => void;
}) {
  const { person, client, onClose, onOpenChip, active = true, onCloseStart } = props;
  const [phase, setPhase] = useState<PersonPhase>({ name: 'loading' });
  const [biographyExpanded, setBiographyExpanded] = useState(false);
  // Фильмография: фильтр «Все / Фильмы / Сериалы» и показ первых 12 строк.
  const [filmKind, setFilmKind] = useState<FilmKind>('all');
  const [filmExpanded, setFilmExpanded] = useState(false);
  // A person with an unparseable key can never open: close once on mount.
  const closedRef = useRef(false);
  // Owner 2026-12-30: въезд/выезд слоя, свайп вправо и «Назад» - общий хук
  // useSwipeBack (как у карточки материала и коллекции).
  const { animatedStyle, panHandlers, close, onLayerLayout } = useSwipeBack({
    onClose,
    onCloseStart,
  });

  // Memoized: a fresh id per render would re-run the load effect deps
  // (CatalogDetailScreen ref-memo pattern).
  const personId = useMemo(() => personIdFromKey(person.key), [person.key]);

  useEffect(() => {
    if (personId === null) {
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
    // Hardware back closes ONLY this window while it is mounted (one step per
    // press; the parent catalog-stack pops one layer).
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      close();
      return true;
    });
    return () => sub.remove();
  }, [personId, onClose, close, active]);

  const load = useCallback(async () => {
    if (personId === null) return;
    setPhase({ name: 'loading' });
    try {
      const { detail, stale } = await fetchPersonDetail(client, personId);
      setPhase({ name: 'ready', detail, stale });
    } catch (error) {
      setPhase({ name: 'error', offline: isTmdbNetworkError(error) });
    }
  }, [client, personId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (personId === null) {
    return <View style={styles.container} />;
  }

  const detail = phase.name === 'ready' ? phase.detail : null;
  // Card data (name, photo) bridges loading; '-' means TMDB has no name.
  const displayName = detail !== null && detail.name !== '-' ? detail.name : person.name;
  const backdropUri = detail !== null ? (detail.photo ?? person.photo) : person.photo;
  // Filmography filter + preview slice (year grouping follows the visible rows).
  const credits = detail !== null ? detail.credits : [];
  const movieCount = credits.filter((credit) => credit.chip.kind === 'movie').length;
  const tvCount = credits.length - movieCount;
  const filteredCredits =
    filmKind === 'all' ? credits : credits.filter((credit) => credit.chip.kind === filmKind);
  const visibleCredits = filmExpanded
    ? filteredCredits
    : filteredCredits.slice(0, FILMO_PREVIEW_ROWS);

  return (
    <Animated.View
      style={[styles.container, animatedStyle]}
      {...panHandlers}
      onLayout={onLayerLayout}
      onAccessibilityEscape={close}
    >
      <OfflineNotice visible={phase.name === 'ready' && phase.stale} floating />
      <CinematicBackdrop
        posterUri={backdropUri}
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
            {/* Owner 2026-12-30: фото слева (чёткое, с отступом, скруглённое,
                с тенью, имя поверх), справа - «личная информация» как на
                странице человека TMDB. */}
            <View style={styles.heroRow}>
              <View style={styles.photoWrap}>
                <OmpImage uri={detail.photo ?? person.photo} style={styles.photo} />
                <Text style={styles.photoName} numberOfLines={3}>
                  {displayName}
                </Text>
              </View>
              <View style={styles.infoCol}>
                {infoRows(detail.info).map((row) => (
                  <View key={row.label} style={styles.infoRow}>
                    <Text style={styles.infoLabel}>{row.label}</Text>
                    <Text style={styles.infoValue}>{row.value}</Text>
                  </View>
                ))}
              </View>
            </View>
            <View style={styles.body}>
              {detail.biography !== '' ? (
                <>
                  <Text
                    style={styles.biography}
                    numberOfLines={
                      !biographyExpanded && detail.biography.length > BIOGRAPHY_COLLAPSE_CHARS
                        ? BIOGRAPHY_COLLAPSED_LINES
                        : undefined
                    }
                  >
                    {detail.biography}
                  </Text>
                  {detail.biography.length > BIOGRAPHY_COLLAPSE_CHARS ? (
                    <Pressable
                      onPress={() => setBiographyExpanded((v) => !v)}
                      hitSlop={8}
                      accessibilityRole="button"
                      style={styles.moreLinkWrap}
                    >
                      <Text style={styles.moreLink}>
                        {biographyExpanded ? 'Свернуть' : 'Ещё'}
                      </Text>
                    </Pressable>
                  ) : null}
                </>
              ) : (
                <Text style={styles.muted}>Описание отсутствует</Text>
              )}
              {/* Owner 2026-12-30: хронология ролей как на странице человека
                  TMDB - год слева (один раз на год), постер, название и роль;
                  нажатие открывает материал. */}
              {detail.credits.length > 0 ? (
                <View style={styles.filmoWrap}>
                  <Text style={styles.sectionLabel}>Фильмография</Text>
                  <View style={styles.filmChips}>
                    {FILM_FILTERS.map((filter) => {
                      // A kind the person has no credits for is not offered.
                      if (filter.key === 'movie' && movieCount === 0) return null;
                      if (filter.key === 'tv' && tvCount === 0) return null;
                      const active = filmKind === filter.key;
                      return (
                        <Pressable
                          key={filter.key}
                          onPress={() => {
                            setFilmKind(filter.key);
                            setFilmExpanded(false);
                          }}
                          accessibilityRole="button"
                          accessibilityState={{ selected: active }}
                          style={[styles.filmChip, active ? styles.filmChipOn : null]}
                        >
                          <Text style={[styles.filmChipText, active ? styles.filmChipTextOn : null]}>
                            {filter.label}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                  {visibleCredits.map((credit, index) => {
                    const prev = index > 0 ? visibleCredits[index - 1] : undefined;
                    const showYear = credit.chip.year !== '' && credit.chip.year !== prev?.chip.year;
                    const row = (
                      <View style={styles.filmoRow}>
                        <Text style={styles.filmoYear}>{showYear ? credit.chip.year : ''}</Text>
                        <OmpImage uri={credit.chip.poster} style={styles.filmoPoster} />
                        <View style={styles.filmoInfo}>
                          <Text style={styles.filmoTitle} numberOfLines={2}>
                            {credit.chip.title}
                          </Text>
                          {credit.character !== '' ? (
                            <Text style={styles.filmoRole} numberOfLines={1}>
                              {credit.character}
                            </Text>
                          ) : null}
                        </View>
                      </View>
                    );
                    if (onOpenChip === undefined) return <View key={credit.chip.key}>{row}</View>;
                    return (
                      <Pressable
                        key={credit.chip.key}
                        onPress={() => onOpenChip(credit.chip)}
                        accessibilityRole="button"
                        accessibilityLabel={credit.chip.title}
                        style={({ pressed }) => (pressed ? { opacity: 0.85 } : null)}
                      >
                        {row}
                      </Pressable>
                    );
                  })}
                  {filteredCredits.length > FILMO_PREVIEW_ROWS ? (
                    <Pressable
                      onPress={() => setFilmExpanded((value) => !value)}
                      hitSlop={8}
                      accessibilityRole="button"
                      style={styles.moreLinkWrap}
                    >
                      <Text style={styles.moreLink}>
                        {filmExpanded ? 'Свернуть' : 'Показать все'}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              ) : null}
            </View>
          </ScrollView>
        ) : null}
      </CinematicBackdrop>
    </Animated.View>
  );
}

/** Label/value rows for the right column; empty facts are hidden. */
function infoRows(info: PersonInfo): Array<{ label: string; value: string }> {
  const fields: Array<[string, string]> = [
    ['Известность за', info.knownFor],
    ['Пол', info.gender],
    ['Дата рождения', info.birthday],
    ['Дата смерти', info.deathday],
    ['Место рождения', info.placeOfBirth],
  ];
  return fields
    .filter(([, value]) => value !== '')
    .map(([label, value]) => ({ label, value }));
}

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
  // Same bottom clearance as CollectionScreen (gesture area + margin).
  scrollContent: { paddingBottom: 260 },
  // Owner 2026-12-30: фото слева, справа - информация об актёре.
  heroRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 12,
    paddingHorizontal: 16,
    marginTop: 12,
  },
  photoWrap: {
    width: 140,
    height: 210,
    borderRadius: radius.lg,
    overflow: 'hidden',
    backgroundColor: colors.surface,
    elevation: 6,
    shadowColor: colors.bg,
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.4,
    shadowRadius: 10,
  },
  photo: { width: '100%', height: '100%' },
  infoCol: { flex: 1, gap: 8, paddingTop: 2 },
  infoRow: { gap: 1 },
  infoLabel: { color: colors.muted, fontSize: fontSize.md },
  infoValue: { color: colors.text, fontSize: fontSize.lg, lineHeight: 18 },
  photoName: {
    position: 'absolute',
    left: 10,
    right: 10,
    bottom: 10,
    color: colors.text,
    fontSize: fontSize.title,
    fontWeight: fontWeight.bold,
    textShadowColor: colors.bg,
    textShadowOffset: { width: 0, height: 2 },
    textShadowRadius: 12,
  },
  body: { paddingHorizontal: 16, paddingTop: 12, gap: 8 },
  biography: { color: colors.text, fontSize: fontSize.xl, lineHeight: 21 },
  moreLinkWrap: { alignSelf: 'flex-start', marginTop: -4 },
  moreLink: { color: colors.accent, fontSize: fontSize.lg, fontWeight: fontWeight.medium },
  muted: { color: colors.muted, fontSize: fontSize.lg },
  retryWrap: { marginTop: 12 },
  // Owner 2026-12-30: хронология ролей (год · постер · название/роль).
  filmoWrap: { marginTop: 8, gap: 6 },
  // Фильтр фильмографии: чипы 6 px, как чипы сезонов в карточке материала.
  filmChips: { flexDirection: 'row', gap: 8, paddingVertical: 2 },
  filmChip: {
    backgroundColor: colors.surface,
    borderRadius: radius.sm,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  filmChipOn: { backgroundColor: colors.accent },
  filmChipText: { color: colors.muted, fontSize: fontSize.md },
  filmChipTextOn: { color: colors.onAccent, fontWeight: fontWeight.semibold },
  filmoRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 4 },
  filmoYear: { width: 40, color: colors.muted, fontSize: fontSize.lg, fontWeight: fontWeight.medium },
  filmoPoster: { width: 44, height: 66, borderRadius: radius.sm },
  filmoInfo: { flex: 1, gap: 2 },
  filmoTitle: { color: colors.text, fontSize: fontSize.lg, fontWeight: fontWeight.medium },
  filmoRole: { color: colors.muted, fontSize: fontSize.md },
  sectionLabel: { color: colors.text, fontSize: fontSize.xl, fontWeight: fontWeight.semibold },
});
