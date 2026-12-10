// Platform module (app shell plan Task 1). Canonical Platform type + the
// ?platform= parser (moved verbatim from main.tsx, behavior unchanged) plus
// the minimal PlatformAdapter config for the Phase 2 skeleton: input mode +
// navigation layout per platform (Roadmap Phase 2 "Platform adapters";
// client TZ platform matrix: mobile touch-first, desktop mouse/keyboard,
// TV remote-first).
//
// Pure module: no DOM/window access - the query string is passed in as a
// string, so the gate logic stays unit-testable without DOM libraries
// (owner decision: no new test dependencies). Chromium 53 baseline: no
// optional chaining, no nullish coalescing (repo rule, splash plan
// precedent).

export type Platform = 'mobile' | 'desktop' | 'tv';

export interface PlatformAdapter {
  input: 'touch' | 'pointer-keyboard' | 'd-pad';
  // Declarative nav layout per platform (plan Task 1). Not consumed by
  // TS code in the skeleton: the layout is owned by CSS via
  // [data-omp-platform] selectors (styles.css, desktop.css, tv.css), and
  // Shell branches on `input` only. Kept as the canonical description for
  // future JS consumers (runtime bridge, native hosts) - review finding.
  navLayout: 'bottom-bar' | 'side-bar' | 'top-rail';
}

// Allowlist: mobile|desktop|tv, default mobile (splash TZ section 2 matrix).
// The host owns platform selection via ?platform=; runtime sniffing is a
// later slice (platform adapters phase).
export function parsePlatform(search: string): Platform {
  const requested = new URLSearchParams(search).get('platform');
  if (requested === 'mobile' || requested === 'desktop' || requested === 'tv') {
    return requested;
  }
  return 'mobile';
}

// Input mode + navigation layout per platform (app shell plan decisions
// 1-2): mobile = touch + bottom bar (5 items + FAB), desktop = pointer +
// keyboard + side bar, TV = d-pad remote + top rail (no hover).
export function getAdapter(platform: Platform): PlatformAdapter {
  if (platform === 'desktop') {
    return { input: 'pointer-keyboard', navLayout: 'side-bar' };
  }
  if (platform === 'tv') {
    return { input: 'd-pad', navLayout: 'top-rail' };
  }
  return { input: 'touch', navLayout: 'bottom-bar' };
}