/**
 * useSwipeBack - shared slide-in / swipe-right-to-close behavior of the
 * catalog overlay layers (movie card, collection, person). One hook instead of
 * three copies:
 *   - the layer slides in from the right (220 ms ease-out) on its first
 *     layout - not in a mount effect: Fabric attaches native views
 *     asynchronously, and a native-driver timing started before the view was
 *     attached could be dropped (layer stayed off-screen at translateX=width,
 *     close callbacks never fired - observed 2026-12-30);
 *   - a right swipe drags the layer after the finger (no jump: the finger
 *     offset at capture is subtracted), dims it slightly, closes on a fast
 *     swipe or past 80 px, otherwise springs back;
 *   - close() slides the layer out (200 ms) and calls onClose; the start
 *     callback runs even for an interrupted animation, so the layer pops.
 *
 * Usage: spread panHandlers and pass onLayout + animatedStyle (+ enabled).
 */
import { useCallback, useMemo, useRef } from 'react';
import { Animated, Dimensions, Easing, PanResponder } from 'react-native';

const ENTER_DURATION = 220;
const CLOSE_DURATION = 200;
const SWIPE_DIM_DISTANCE = 320;
const SWIPE_DIM_MAX = 0.18;
/** Back swipe must start near the left edge, so horizontal rows keep their
 * rightward scroll gestures (Greptile PR #95). */
const SWIPE_EDGE_START = 24;

export interface SwipeBackOptions {
  /** False disables the gesture (e.g. while a modal/sheet is open). */
  enabled?: boolean;
  onClose: () => void;
  /** Called once when the close animation starts (the overlay stack blocks
   * new pushes while an entry is leaving, CodeRabbit PR #95). */
  onCloseStart?: () => void;
}

export interface SwipeBack {
  /** Transform + opacity for the layer's Animated.View. */
  animatedStyle: {
    transform: Array<{ translateX: Animated.Value }>;
    opacity: Animated.Value;
  };
  panHandlers: ReturnType<typeof PanResponder.create>['panHandlers'];
  /** Animated close: slide out, then onClose. Idempotent. */
  close: () => void;
  /** Call from the layer's onLayout (starts the slide-in once). */
  onLayerLayout: () => void;
}

export function useSwipeBack(options: SwipeBackOptions): SwipeBack {
  const { enabled = true, onClose, onCloseStart } = options;
  // One captured width: the off-screen start and the close target always match.
  const widthRef = useRef(Dimensions.get('window').width);
  const slideX = useRef(new Animated.Value(widthRef.current)).current;
  const slideOpacity = useRef(new Animated.Value(1)).current;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onCloseStartRef = useRef(onCloseStart);
  onCloseStartRef.current = onCloseStart;
  const enteredRef = useRef(false);
  const closingRef = useRef(false);
  const startedRef = useRef(false);
  const grantDxRef = useRef(0);

  const close = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    onCloseStartRef.current?.();
    Animated.timing(slideX, {
      toValue: widthRef.current,
      duration: CLOSE_DURATION,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start(() => {
      onCloseRef.current();
    });
  }, [slideX]);

  const pan = useMemo(() => {
    const springBack = (velocity?: number) => {
      Animated.parallel([
        Animated.spring(slideX, {
          toValue: 0,
          velocity,
          bounciness: 0,
          useNativeDriver: true,
        }),
        Animated.timing(slideOpacity, {
          toValue: 1,
          duration: 150,
          useNativeDriver: true,
        }),
      ]).start();
    };
    return PanResponder.create({
      onMoveShouldSetPanResponderCapture: (_evt, g) =>
        enabledRef.current &&
        enteredRef.current &&
        g.x0 <= SWIPE_EDGE_START &&
        g.dx > 10 &&
        Math.abs(g.dx) > Math.abs(g.dy) * 1.5,
      onPanResponderGrant: (_evt, g) => {
        // Finger offset at capture: the layer starts from zero, no jump.
        grantDxRef.current = Math.max(0, g.dx);
        slideX.setValue(0);
      },
      onPanResponderMove: (_evt, g) => {
        const offset = Math.max(0, g.dx - grantDxRef.current);
        slideX.setValue(offset);
        slideOpacity.setValue(1 - (Math.min(offset, SWIPE_DIM_DISTANCE) / SWIPE_DIM_DISTANCE) * SWIPE_DIM_MAX);
      },
      onPanResponderRelease: (_evt, g) => {
        const moved = Math.max(0, g.dx - grantDxRef.current);
        // Fast swipe or past the threshold closes the layer.
        if (moved > 80 || (moved > 20 && g.vx > 0.5)) {
          close();
        } else {
          springBack(g.vx);
        }
      },
      onPanResponderTerminate: () => springBack(),
    });
  }, [slideX, slideOpacity, close]);

  const onLayerLayout = useCallback(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    Animated.timing(slideX, {
      toValue: 0,
      duration: ENTER_DURATION,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start(({ finished }) => {
      // An interrupted enter (close() during the slide-in) must not re-arm
      // the swipe gesture on a layer that is already leaving.
      if (finished && !closingRef.current) enteredRef.current = true;
    });
  }, [slideX]);

  const animatedStyle = useMemo(
    () => ({ transform: [{ translateX: slideX }], opacity: slideOpacity }),
    [slideX, slideOpacity],
  );

  return { animatedStyle, panHandlers: pan.panHandlers, close, onLayerLayout };
}
