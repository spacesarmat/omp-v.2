/**
 * OMP brand logo rendered with plain RN views (no svg dependency): outer
 * rounded-rect frame, 5+5 film-strip squares and a play triangle.
 * Shape geometry mirrors apps/client/src/assets/logo.svg (viewBox 100x100)
 * scaled to `size`. The frame stroke emulates SVG
 * `vector-effect: non-scaling-stroke` (owner decision 2026-12-25), capped
 * at 7 screen px: below that cap the stroke scales with size (a pure fixed
 * 7px rendered the 28px header logo as an unreadable blob — device check).
 * (react-native-svg types vectorEffect but does not implement it natively —
 * issue #885, hence the manual emulation.)
 */
import { View } from 'react-native';
import { colors } from './tokens';

interface LogoProps {
  size: number;
}

export function Logo({ size }: LogoProps) {
  const u = size / 100;
  const stroke = Math.min(7, size * 0.07);
  const square = (i: number, top: boolean) => (
    <View
      key={`${top ? 't' : 'b'}-${i}`}
      style={{
        position: 'absolute',
        left: (23 + i * 12) * u,
        top: (top ? 29 : 66) * u,
        width: 6 * u,
        height: 5 * u,
        borderRadius: 1.5 * u,
        backgroundColor: colors.accent,
      }}
    />
  );
  return (
    <View style={{ width: size, height: size }}>
      <View
        style={{
          position: 'absolute',
          left: 14 * u,
          top: 22 * u,
          width: 72 * u,
          height: 56 * u,
          borderRadius: 10 * u,
          borderWidth: stroke,
          borderColor: colors.accent,
        }}
      />
      {[0, 1, 2, 3, 4].map((i) => square(i, true))}
      {[0, 1, 2, 3, 4].map((i) => square(i, false))}
      {/* Play triangle: path M44 41 L59 50 L44 59 Z, fill #E8EAF0 (border
          trick; the vertex circles used for rounded joins rendered broken
          on Android — dropped, 2026-12-25). */}
      <View
        style={{
          position: 'absolute',
          left: 44 * u,
          top: 41 * u,
          width: 0,
          height: 0,
          borderTopWidth: 9 * u,
          borderTopColor: 'transparent',
          borderBottomWidth: 9 * u,
          borderBottomColor: 'transparent',
          borderLeftWidth: 15 * u,
          borderLeftColor: colors.logoMark,
        }}
      />
    </View>
  );
}