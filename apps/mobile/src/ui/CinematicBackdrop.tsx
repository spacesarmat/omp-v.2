/**
 * CinematicBackdrop - full-window background built from a poster (owner TZ
 * 2026-12-29). Layers, bottom to top:
 *   1. blurred poster copy (cover, scaled up so blur edges never show) -
 *      one Image layer per visible poster, native blurRadius, no JS pixel work;
 *   2. flat darkening (overlayOpacity) + smooth top/bottom and side vignette
 *      gradients (owner 2026-12-30: no steps - RN 0.89 backgroundImage
 *      CSS gradients on Fabric, no new dependency);
 *   3. optional soft center bloom (ambientGlow, radial-gradient) - the
 *      poster's own blurred colors lighten the center; there is no
 *      dominant-color extraction (that needs a native image-color library),
 *      so the poster colors are the ambient source and the base surface is
 *      the fallback;
 *   4. children (crisp main poster + interface).
 *
 * Poster changes cross-fade: the old layer stays visible until the new image
 * fires onLoad, then the new layer fades in over transitionDuration and the
 * old one is dropped (or reverted on error). No flash on slow networks.
 * Prefetched URLs are remembered per process so a re-opened poster is cached.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Animated, Easing, Image, StyleSheet, View } from 'react-native';
import { colors } from './tokens';

export interface CinematicBackdropProps {
  posterUri: string | null;
  blurRadius?: number;
  overlayOpacity?: number;
  transitionDuration?: number;
  ambientGlow?: boolean;
  children?: ReactNode;
}

const DEFAULT_BLUR_RADIUS = 40;
const DEFAULT_OVERLAY_OPACITY = 0.58;
const DEFAULT_TRANSITION_DURATION = 400;

/** Vertical vignette: dark top, clear middle, dark bottom - one smooth fill. */
const VERTICAL_VIGNETTE =
  'linear-gradient(to bottom, rgba(0, 0, 0, 0.42) 0%, rgba(0, 0, 0, 0.0) 26%, ' +
  'rgba(0, 0, 0, 0.06) 52%, rgba(0, 0, 0, 0.55) 100%)';
/** Side vignette: both edges darker than the center. */
const SIDE_VIGNETTE =
  'linear-gradient(to right, rgba(0, 0, 0, 0.28) 0%, rgba(0, 0, 0, 0.0) 14%, ' +
  'rgba(0, 0, 0, 0.0) 86%, rgba(0, 0, 0, 0.28) 100%)';
/** Soft center bloom (ambientGlow). */
const AMBIENT_BLOOM =
  'radial-gradient(circle at 50% 42%, rgba(255, 255, 255, 0.07) 0%, ' +
  'rgba(255, 255, 255, 0.0) 70%)';

interface BackdropLayer {
  id: number;
  uri: string;
  opacity: Animated.Value;
}

/** Process-wide prefetch cache: each poster URL is prefetched once. */
const prefetched = new Set<string>();

export function CinematicBackdrop(props: CinematicBackdropProps) {
  const {
    posterUri,
    blurRadius = DEFAULT_BLUR_RADIUS,
    overlayOpacity = DEFAULT_OVERLAY_OPACITY,
    transitionDuration = DEFAULT_TRANSITION_DURATION,
    ambientGlow = false,
    children,
  } = props;

  const [layers, setLayers] = useState<BackdropLayer[]>([]);
  const layersRef = useRef<BackdropLayer[]>([]);
  const nextIdRef = useRef(0);
  const lastPosterRef = useRef<string | null>(null);
  const startedRef = useRef<Set<number>>(new Set());

  const applyLayers = useCallback((next: BackdropLayer[]) => {
    layersRef.current = next;
    // Forget load marks of dropped layers (the id set never grows unbounded).
    const alive = new Set(next.map((layer) => layer.id));
    for (const id of startedRef.current) {
      if (!alive.has(id)) startedRef.current.delete(id);
    }
    setLayers(next);
  }, []);

  // Stop all layer animations on unmount (no leaks on fast switching).
  useEffect(
    () => () => {
      for (const layer of layersRef.current) {
        layer.opacity.stopAnimation();
      }
    },
    [],
  );

  useEffect(() => {
    if (posterUri === lastPosterRef.current) return;
    lastPosterRef.current = posterUri;
    const prev = layersRef.current;
    if (posterUri === null) {
      if (prev.length === 0) return;
      for (const layer of prev) {
        layer.opacity.stopAnimation();
      }
      let pending = prev.length;
      for (const layer of prev) {
        Animated.timing(layer.opacity, {
          toValue: 0,
          duration: transitionDuration,
          easing: Easing.out(Easing.quad),
          useNativeDriver: true,
        }).start(() => {
          pending -= 1;
          if (pending === 0) {
            applyLayers(layersRef.current.filter((item) => !prev.includes(item)));
          }
        });
      }
      return;
    }
    if (!prefetched.has(posterUri)) {
      prefetched.add(posterUri);
      Image.prefetch(posterUri).catch(() => undefined);
    }
    const layer: BackdropLayer = {
      id: (nextIdRef.current += 1),
      uri: posterUri,
      opacity: new Animated.Value(0),
    };
    applyLayers([...prev, layer]);
  }, [posterUri, transitionDuration, applyLayers]);

  const onLayerLoad = useCallback(
    (layer: BackdropLayer) => {
      if (startedRef.current.has(layer.id)) return;
      startedRef.current.add(layer.id);
      Animated.timing(layer.opacity, {
        toValue: 1,
        duration: transitionDuration,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      }).start(({ finished }) => {
        if (!finished) return;
        const current = layersRef.current;
        const top = current[current.length - 1];
        if (top !== undefined && top.id === layer.id && current.length > 1) {
          applyLayers([layer]);
        }
      });
    },
    [transitionDuration, applyLayers],
  );

  const onLayerError = useCallback(
    (layer: BackdropLayer) => {
      // Drop the failed layer; the previous one (if still present) or the
      // flat root background shows through - never a blank flash.
      applyLayers(layersRef.current.filter((item) => item.id !== layer.id));
    },
    [applyLayers],
  );

  const dimColor = 'rgba(0, 0, 0, ' + overlayOpacity.toFixed(2) + ')';

  return (
    <View style={styles.root}>
      {layers.map((layer) => (
        <Animated.View
          key={layer.id}
          style={[StyleSheet.absoluteFill, { opacity: layer.opacity }]}
          pointerEvents="none"
        >
          <Image
            source={{ uri: layer.uri }}
            style={styles.image}
            resizeMode="cover"
            blurRadius={blurRadius}
            onLoad={() => onLayerLoad(layer)}
            onError={() => onLayerError(layer)}
          />
        </Animated.View>
      ))}
      {ambientGlow ? <View style={[StyleSheet.absoluteFill, styles.ambient]} pointerEvents="none" /> : null}
      <View style={[StyleSheet.absoluteFill, { backgroundColor: dimColor }]} pointerEvents="none" />
      <View style={[StyleSheet.absoluteFill, styles.verticalVignette]} pointerEvents="none" />
      <View style={[StyleSheet.absoluteFill, styles.sideVignette]} pointerEvents="none" />
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  // The root fill is the fallback while the first poster loads or if it fails.
  root: { flex: 1, backgroundColor: colors.bg },
  // Scaled past the window so the blurred edge never shows as a clear border.
  image: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    transform: [{ scale: 1.15 }],
  },
  // Soft center bloom: the poster colors stay visible in the middle while the
  // vignette darkens the edges.
  ambient: { backgroundImage: AMBIENT_BLOOM },
  verticalVignette: { backgroundImage: VERTICAL_VIGNETTE },
  sideVignette: { backgroundImage: SIDE_VIGNETTE },
});
