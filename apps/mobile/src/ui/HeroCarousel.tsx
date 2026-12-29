/**
 * Hero carousel for the catalog redesign (plan 2026-12-28-catalog-redesign,
 * Task 2) — the Apple-TV-style hero block: a 16:9 backdrop with title +
 * ★ rating, a «▶ Смотреть» accent-pill CTA and dot indicators. Auto-rotates
 * through the hero chips every 4 s; rotation pauses briefly on any touch
 * interaction (backdrop/CTA/dot press) so it never fights the user, and a
 * restrained opacity fade marks each slide change (no parallax, per brief).
 *
 * Rotation logic is REUSED from Task 1 (catalog-hero.ts): pickHeroChips
 * (dedupe + cap 5) and nextHeroIndex (wrap-around) — not reimplemented here.
 * Image fallback mirrors CatalogDetailScreen.imageBlock (failed-image set ->
 * surface placeholder). Colors/radii only from tokens.ts; an empty hero set
 * renders nothing (the parent owns the empty/error states).
 */
import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { Animated, Image, Pressable, StyleSheet, Text, View } from 'react-native';
import { colors, fontSize, fontWeight, radius } from './tokens';
import { OmpButton } from './components';
import { nextHeroIndex, pickHeroChips } from './catalog-hero';
import type { Chip } from '../../../client/src/tmdb/catalog';

// Hero shows at most 5 chips (redesign brief; pickHeroChips caps internally).
const HERO_CHIP_COUNT = 5;
// Auto-rotation period (brief: 4 s).
const ROTATION_MS = 4000;
// Rotation stays paused this long after a touch interaction, then resumes
// (bounded pause — it can never stick paused forever).
const RESUME_MS = 5000;
// Restrained slide-change fade (opacity only, per the brief's animation rule).
const FADE_MS = 250;

interface HeroCarouselProps {
  /** Full chip feed; the first HERO_CHIP_COUNT (deduped) chips become the hero. */
  chips: Chip[];
  /** Open the pressed material (backdrop/CTA tap) — parent decides where. */
  onPress: (chip: Chip) => void;
}

export function HeroCarousel({ chips, onPress }: HeroCarouselProps): ReactElement | null {
  const hero = useMemo(() => pickHeroChips(chips, HERO_CHIP_COUNT), [chips]);
  const [index, setIndex] = useState(0);
  // Backdrop URLs that failed to load fall back to the surface placeholder.
  const [failedImages, setFailedImages] = useState<ReadonlySet<string>>(new Set());
  // Rotation pause state: set on touch, auto-cleared by the resume timer.
  const pausedRef = useRef(false);
  const resumeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fade = useRef(new Animated.Value(1)).current;
  // Clamp-safe read: a stale index (feed shrank) falls back to the first chip.
  const current = hero[index] ?? hero[0];

  // Keep the index in range when the hero set shrinks (mode switch / retry).
  useEffect(() => {
    setIndex((value) => (value >= hero.length ? 0 : value));
  }, [hero.length]);

  // Auto-rotation: advance every ROTATION_MS while no touch pause is active.
  useEffect(() => {
    if (hero.length <= 1) {
      return;
    }
    const timer = setInterval(() => {
      if (pausedRef.current) {
        return;
      }
      setIndex((value) => nextHeroIndex(value, hero.length));
    }, ROTATION_MS);
    return () => clearInterval(timer);
  }, [hero.length]);

  // Clear a pending resume timer on unmount (no stray timer after navigation).
  useEffect(
    () => () => {
      if (resumeTimerRef.current !== null) {
        clearTimeout(resumeTimerRef.current);
      }
    },
    [],
  );

  // Restrained opacity fade-in on every slide change (index or chip swap).
  useEffect(() => {
    fade.setValue(0);
    Animated.timing(fade, {
      toValue: 1,
      duration: FADE_MS,
      useNativeDriver: true,
    }).start();
  }, [index, current?.key, fade]);

  if (current === undefined) {
    // Empty hero set: render nothing (parent owns the empty/error states).
    return null;
  }
  // Narrowed alias: TS does not flow the guard above into the closures below.
  const chip: Chip = current;

  // Gesture-pause contract (CodeRabbit PR #93 round 2): rotation stays paused
  // for the FULL gesture — pause on touch START (onPressIn), and the RESUME_MS
  // delay only starts on release/cancel via scheduleResume() (onPressOut; RN
  // Pressable fires onPressOut on release/cancel). A hold longer than RESUME_MS
  // therefore can never let a tick rotate under the finger.
  function pauseRotation() {
    pausedRef.current = true;
    if (resumeTimerRef.current !== null) {
      clearTimeout(resumeTimerRef.current);
    }
  }

  // Start the bounded resume delay (touch released/cancelled).
  function scheduleResume() {
    if (resumeTimerRef.current !== null) {
      clearTimeout(resumeTimerRef.current);
    }
    resumeTimerRef.current = setTimeout(() => {
      pausedRef.current = false;
    }, RESUME_MS);
  }

  // CodeRabbit PR #93 round 3 (R2): RN 0.89 dispatches non-pointer
  // (accessibility) activations straight to onPress WITHOUT onPressIn/
  // onPressOut — an a11y activation would otherwise not pause rotation at
  // all. The pairing (pauseRotation() then scheduleResume()) keeps the
  // bounded resume timer armed on BOTH dispatch paths: for touch it is
  // race-safe (onPressOut already armed a timer; re-pausing and re-arming
  // nets out to paused + bounded resume — no stuck pause, no race), for
  // a11y it supplies the missing pause.
  function openChip() {
    pauseRotation();
    scheduleResume();
    onPress(chip);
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

  return (
    <View style={styles.container}>
      <Pressable
        onPress={openChip}
        // Greptile PR #93 P2 (F4) + CodeRabbit PR #93 round 2: pause on touch
        // START, resume delay starts on release/cancel (onPressOut) — a hold
        // longer than RESUME_MS must not rotate under the finger.
        onPressIn={pauseRotation}
        onPressOut={scheduleResume}
        style={({ pressed }) => [styles.card, pressed ? styles.backdropPressed : null]}
      >
        {/* Owner 2026-12-29: no shading over the artwork — the picture shows
            clean, the title/rating/CTA live in a solid surface panel below. */}
        <View style={styles.backdrop}>
          <Animated.View style={[StyleSheet.absoluteFill, { opacity: fade }]}>
            {/* Greptile PR #93 P2 (F5): wide backdrop for the 16:9 frame; the
                portrait poster is the fallback, then the placeholder chain. */}
            {imageBlock(chip.backdrop ?? chip.poster, StyleSheet.absoluteFill)}
          </Animated.View>
        </View>
        <View style={styles.info}>
          <Text style={styles.title} numberOfLines={2}>
            {chip.title}
          </Text>
          <View style={styles.ctaRow}>
            {chip.rating !== '' ? <Text style={styles.rating}>★ {chip.rating}</Text> : null}
            <View style={styles.ctaWrap}>
              <OmpButton
                label="▶ Смотреть"
                radiusOverride={radius.xs}
                padHorizontal={20}
                onPress={openChip}
                // CodeRabbit PR #93 round 2: pause the rotation for the full
                // CTA gesture (a tick mid-press must not swap the title).
                onPressIn={pauseRotation}
                onPressOut={scheduleResume}
              />
            </View>
          </View>
        </View>
      </Pressable>
      {hero.length > 1 ? (
        <View style={styles.dots}>
          {hero.map((item, dotIndex) => (
            <Pressable
              key={item.key}
              hitSlop={12}
              // CodeRabbit PR #93 round 3 (R1): a bare dot View has no
              // accessible name — expose the chip title and the selection
              // state to screen readers.
              accessibilityLabel={item.title}
              accessibilityState={{ selected: dotIndex === index }}
              // Greptile PR #93 P2 (F4) + CodeRabbit round 2: pause on touch
              // START, resume delay on release/cancel (onPressOut).
              onPressIn={pauseRotation}
              onPressOut={scheduleResume}
              // CodeRabbit PR #93 round 3 (R2): a11y clicks skip
              // onPressIn/onPressOut (RN 0.89), so the onPress body pairs
              // pauseRotation() + scheduleResume() itself — same pairing as
              // openChip: race-safe for touch presses (net effect identical:
              // paused + bounded resume armed), required for a11y dispatch.
              onPress={() => {
                pauseRotation();
                scheduleResume();
                setIndex(dotIndex);
              }}
            >
              <View style={[styles.dot, dotIndex === index ? styles.dotActive : null]} />
            </Pressable>
          ))}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    marginHorizontal: 16,
  },
  // Rounded card: 16:9 artwork on top, solid surface caption below.
  card: {
    borderRadius: radius.lg,
    overflow: 'hidden',
    backgroundColor: colors.surface,
  },
  backdrop: {
    width: '100%',
    aspectRatio: 16 / 9,
    backgroundColor: colors.surface,
  },
  backdropPressed: {
    opacity: 0.9,
  },
  imageFallback: {
    backgroundColor: colors.surface,
  },
  info: {
    backgroundColor: colors.surface,
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 8,
  },
  title: {
    color: colors.text,
    fontSize: fontSize.title,
    fontWeight: fontWeight.bold,
  },
  ctaRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  rating: {
    color: colors.accent,
    fontSize: fontSize.lg,
    fontWeight: fontWeight.semibold,
  },
  ctaWrap: {
    marginLeft: 'auto',
  },
  dots: {
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    gap: 6,
    marginTop: 8,
  },
  // Owner 2026-12-29: dots 8 dp, the active one is a wider pill.
  dot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: colors.muted,
  },
  dotActive: {
    width: 16,
    borderRadius: 4,
    backgroundColor: colors.accent,
  },
});