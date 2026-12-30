/**
 * Design tokens for the OMP mobile UI - 1:1 with Penpot «OMP Mobile» boards
 * (Splash / TorrServer / Auth modal / Home, page «Page 1») and client mobile
 * TZ section 5.4 / apps/client/src/styles/tokens.css. Values only from the
 * token set; do not introduce ad-hoc colors here.
 */
export const colors = {
  bg: '#101115',
  surface: '#181b22',
  text: '#eeeeee',
  muted: '#9aa1ab',
  accent: '#f5b700',
  onAccent: '#101115',
  ok: '#3add83',
  // Semantic negative tone (status «Закрыт»/«Отменён»; owner request 2026-12-29).
  danger: '#e5484d',
  logoMark: '#e8eaf0',
  overlay: 'rgba(0, 0, 0, 0.6)',
  // Owner 2026-12-30: translucent dark plate for secondary buttons over the
  // cinematic backdrop («Трейлер»).
  surfaceTranslucent: 'rgba(24, 27, 34, 0.78)',
} as const;

export const radius = {
  /** Small non-button geometry (e.g. thumbnails, inputs). */
  xs: 4,
  /** ALL buttons, pill buttons and chips (owner rule 2026-12-29: 6 px). */
  sm: 6,
  md: 8,
  lg: 12,
  /** Drag handles of bottom sheets only (not a button). */
  pill: 20,
} as const;

export const fontSize = {
  xs: 9,
  sm: 10,
  md: 11,
  base: 12,
  lg: 13,
  xl: 14,
  xxl: 16,
  title: 20,
  // Mobile UI audit FIX-14: bottom-bar tab label size - the previous inline
  // expression was fontSize.xs * 1.15 (owner 2026-12-25: bottom-bar labels
  // +15%); computed once here so both HomeScreen labels keep the exact same
  // value as the inline expression they replace.
  tabLabel: 9 * 1.15,
} as const;

export const fontWeight = {
  regular: '400',
  medium: '500',
  semibold: '600',
  bold: '700',
} as const;