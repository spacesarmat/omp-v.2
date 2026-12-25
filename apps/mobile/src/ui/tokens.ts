/**
 * Design tokens for the OMP mobile UI — 1:1 with Penpot «OMP Mobile» boards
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
  logoMark: '#e8eaf0',
  overlay: 'rgba(0, 0, 0, 0.6)',
} as const;

export const radius = {
  sm: 6,
  md: 8,
  lg: 12,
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
} as const;

export const fontWeight = {
  regular: '400',
  medium: '500',
  semibold: '600',
  bold: '700',
} as const;