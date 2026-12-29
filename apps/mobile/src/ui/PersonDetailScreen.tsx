/**
 * Person detail screen (plan 2026-12-29-mobile-catalog-extension Task 5,
 * spec §1): the «Люди» tile tap opens this full-screen overlay — TMDB
 * /person/{id} + movie_credits mapped by data/tmdb-person.ts (name, photo,
 * biography, «Известно по» chips, cap 10). «Известно по» tiles tap through
 * the parent's onOpenChip (detail stack push, catalog-stack helper); without
 * a handler they render inert (never dead-pressable, Task 4 pattern).
 * Hardware Back closes this window while it is mounted; the parent helper
 * decides what the pop reveals (stack top first, person last).
 *
 * Loading/error states follow the CatalogDetailScreen pattern («Загрузка…» /
 * «Не удалось загрузить описание» + Повторить); fixed-RU strings only —
 * upstream failure messages are never shown (ADR-023 hygiene).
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
import { colors, fontSize, fontWeight, radius } from './tokens';
import { OmpButton } from './components';
import type { Chip } from '../../../client/src/tmdb/catalog';
import type { TmdbClient } from '../../../client/src/tmdb/client';
import { fetchPersonDetail, type PersonDetail } from '../data/tmdb-person';
import type { PersonCard } from '../data/tmdb-people';

type PersonPhase =
  | { name: 'loading' }
  | { name: 'ready'; detail: PersonDetail }
  | { name: 'error' };

const PERSON_KEY_PREFIX = 'person:';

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
  /** Spec §1: «Известно по» tile tap — the parent pushes the chip onto the
   * detail stack (catalog-stack pushChip). Optional until wired; tiles render
   * inert (never dead-pressable) without a handler. */
  onOpenChip?: (chip: Chip) => void;
}) {
  const { person, client, onClose, onOpenChip } = props;
  const [phase, setPhase] = useState<PersonPhase>({ name: 'loading' });
  // Image URLs that failed to load fall back to the empty-image placeholder
  // (CatalogDetailScreen imageBlock pattern).
  const [failedImages, setFailedImages] = useState<ReadonlySet<string>>(new Set());
  // A person with an unparseable key can never open: close once on mount.
  const closedRef = useRef(false);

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
    // Hardware back closes ONLY this window while it is mounted (one step per
    // press; the parent pop order — stack top first, person last — lives in
    // the catalog-stack helper).
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      onClose();
      return true;
    });
    return () => sub.remove();
  }, [personId, onClose]);

  const load = useCallback(async () => {
    if (personId === null) return;
    setPhase({ name: 'loading' });
    try {
      const detail = await fetchPersonDetail(client, personId);
      setPhase({ name: 'ready', detail });
    } catch {
      setPhase({ name: 'error' });
    }
  }, [client, personId]);

  useEffect(() => {
    void load();
  }, [load]);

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

  if (personId === null) {
    return <View style={styles.container} />;
  }

  const detail = phase.name === 'ready' ? phase.detail : null;

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Pressable
          onPress={onClose}
          hitSlop={8}
          style={({ pressed }) => [styles.backPill, pressed ? { opacity: 0.85 } : null]}
        >
          <Text style={styles.back}>Назад</Text>
        </Pressable>
        <Text style={styles.headerTitle} numberOfLines={1}>
          {detail !== null ? detail.name : person.name}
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
          {/* Spec §1: photo block — the TMDB portrait, or the empty-poster
              fallback View when profile_path is absent (null-safe, plan
              review focus 4). */}
          <View style={styles.photoWrap}>
            {imageBlock(detail.photo, styles.photo)}
          </View>
          <View style={styles.body}>
            <Text style={styles.title}>{detail.name}</Text>
            {detail.biography !== '' ? (
              <Text style={styles.biography}>{detail.biography}</Text>
            ) : (
              <Text style={styles.muted}>Описание отсутствует</Text>
            )}
            {detail.knownFor.length > 0 ? (
              <View style={styles.knownForWrap}>
                {/* Spec §1: «Известно по» row — tiles tap through the parent's
                    onOpenChip (detail stack); without a handler they render
                    inert (no dead taps). Cap 10 from mapPersonDetail. */}
                <Text style={styles.sectionLabel}>Известно по</Text>
                <FlatList
                  horizontal
                  data={detail.knownFor}
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={styles.rowContent}
                  keyExtractor={(item) => item.key}
                  renderItem={({ item }) => {
                    const tile = (
                      <View style={styles.knownForItem}>
                        {imageBlock(item.poster, styles.knownForPoster)}
                        <Text style={styles.knownForTitle} numberOfLines={2}>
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
  // Same frosted surface pill as CatalogDetailScreen «Назад».
  backPill: {
    backgroundColor: colors.surface,
    borderRadius: radius.pill,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  headerTitle: {
    flex: 1,
    color: colors.text,
    fontSize: fontSize.xxl,
    fontWeight: fontWeight.semibold,
  },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 24 },
  scroll: { flex: 1 },
  // Same bottom-bar + gesture clearance as CatalogDetailScreen scrollContent
  // (device-smoke verified value; keep it, do not shrink).
  scrollContent: { paddingBottom: 260 },
  // Spec §1: portrait photo block (TMDB w342 portrait), centered; the
  // fallback View keeps the same geometry when photo is null.
  photoWrap: { marginTop: 8, alignItems: 'center' },
  photo: { width: 180, height: 270, borderRadius: radius.md },
  imageFallback: { backgroundColor: colors.surface },
  body: { paddingHorizontal: 16, paddingTop: 12, gap: 8 },
  title: { color: colors.text, fontSize: fontSize.title, fontWeight: fontWeight.bold },
  biography: { color: colors.text, fontSize: fontSize.lg, lineHeight: 19 },
  muted: { color: colors.muted, fontSize: fontSize.lg },
  retryWrap: { marginTop: 12 },
  // «Известно по» row — same tile geometry as the detail «Похожее» row.
  knownForWrap: { marginTop: 8, gap: 6 },
  // Owner 2026-12-29: trailing inset so the last tile scrolls clear of the edge.
  rowContent: { paddingRight: 16 },
  sectionLabel: { color: colors.text, fontSize: fontSize.xl, fontWeight: fontWeight.semibold },
  knownForItem: { width: 64, marginRight: 10, gap: 4, alignItems: 'center' },
  knownForPoster: { width: 64, height: 96, borderRadius: radius.md },
  knownForTitle: { color: colors.text, fontSize: fontSize.sm, textAlign: 'center' },
});