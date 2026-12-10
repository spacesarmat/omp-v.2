// Nav icons + app logo (owner decision 2026-12-11: the mobile bottom bar
// shows icons instead of text labels; the app logo takes the position of
// the "Моё" item).
//
// The four line icons are owner-supplied assets (24x24 viewBox,
// stroke=currentColor, one unified style) embedded inline so the active
// gold color flows through currentColor (owner decision 2026-12-10:
// active nav item = gold). The logo replicates the Splash geometry 1:1
// (Splash.tsx / assets/logo.svg): same viewBox, same part structure. Part
// colors live in styles.css as BEM classes (splash precedent: var() inside
// SVG presentation attributes is not a verified mechanism on the
// Chromium 53 baseline, inline styles are forbidden, hex stays in
// tokens.css). If the brand asset changes, update Splash.tsx and this
// file together.
//
// Chromium 53 baseline: plain JSX only, no modern syntax.

export function CatalogNavIcon() {
  return (
    <svg
      class="omp-nav__icon"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <rect
        x="3.5"
        y="3.5"
        width="7"
        height="7"
        rx="1.5"
        stroke="currentColor"
        stroke-width="1.8"
      />
      <rect
        x="13.5"
        y="3.5"
        width="7"
        height="7"
        rx="1.5"
        stroke="currentColor"
        stroke-width="1.8"
      />
      <rect
        x="3.5"
        y="13.5"
        width="7"
        height="7"
        rx="1.5"
        stroke="currentColor"
        stroke-width="1.8"
      />
      <rect
        x="13.5"
        y="13.5"
        width="7"
        height="7"
        rx="1.5"
        stroke="currentColor"
        stroke-width="1.8"
      />
    </svg>
  );
}

export function NewReleasesNavIcon() {
  return (
    <svg
      class="omp-nav__icon"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="m12 2.8 2.35 5.25 5.7.55-4.3 3.78 1.22 5.6L12 15.1l-4.97 2.88 1.22-5.6-4.3-3.78 5.7-.55L12 2.8Z"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linejoin="round"
      />
      <path
        d="M19.2 2.8v3.1M17.65 4.35h3.1M4.2 17.8v2.2M3.1 18.9h2.2"
        stroke="currentColor"
        stroke-width="1.6"
        stroke-linecap="round"
      />
    </svg>
  );
}

export function RemoteNavIcon() {
  return (
    <svg
      class="omp-nav__icon"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <rect
        x="6.5"
        y="2.5"
        width="11"
        height="19"
        rx="3"
        stroke="currentColor"
        stroke-width="1.8"
      />
      <circle
        cx="12"
        cy="7"
        r="1.4"
        stroke="currentColor"
        stroke-width="1.6"
      />
      <circle
        cx="12"
        cy="13"
        r="3"
        stroke="currentColor"
        stroke-width="1.8"
      />
      <path
        d="M12 11.6v2.8M10.6 13h2.8M9.5 18h1M13.5 18h1"
        stroke="currentColor"
        stroke-width="1.6"
        stroke-linecap="round"
      />
    </svg>
  );
}

export function SettingsNavIcon() {
  return (
    <svg
      class="omp-nav__icon"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M10.1 2.9h3.8l.55 2.15c.55.18 1.06.47 1.52.84l2.1-.7 1.9 3.3-1.55 1.6c.08.6.08 1.2 0 1.8l1.55 1.6-1.9 3.3-2.1-.7c-.46.37-.97.66-1.52.84l-.55 2.15h-3.8l-.55-2.15a6.2 6.2 0 0 1-1.52-.84l-2.1.7-1.9-3.3 1.55-1.6a7 7 0 0 1 0-1.8l-1.55-1.6 1.9-3.3 2.1.7c.46-.37.97-.66 1.52-.84l.55-2.15Z"
        stroke="currentColor"
        stroke-width="1.55"
        stroke-linejoin="round"
      />
      <circle cx="12" cy="11" r="3" stroke="currentColor" stroke-width="1.8" />
    </svg>
  );
}

// App logo for the nav (owner decision 2026-12-11): Splash geometry 1:1,
// rendered at nav scale (size in styles.css). Colors: frame + perf =
// logoAccent (gold brand), play = logo (light); the active state turns
// the play gold (styles.css).
export function AppLogoNavIcon() {
  return (
    <svg
      class="omp-nav__logo-icon"
      viewBox="0 0 100 100"
      aria-hidden="true"
      focusable="false"
    >
      <rect
        class="omp-nav-logo__frame"
        x="14"
        y="22"
        width="72"
        height="56"
        rx="10"
        stroke-width="7"
      />
      <g class="omp-nav-logo__perf">
        <rect x="23" y="29" width="6" height="5" rx="1.5" />
        <rect x="35" y="29" width="6" height="5" rx="1.5" />
        <rect x="47" y="29" width="6" height="5" rx="1.5" />
        <rect x="59" y="29" width="6" height="5" rx="1.5" />
        <rect x="71" y="29" width="6" height="5" rx="1.5" />
        <rect x="23" y="66" width="6" height="5" rx="1.5" />
        <rect x="35" y="66" width="6" height="5" rx="1.5" />
        <rect x="47" y="66" width="6" height="5" rx="1.5" />
        <rect x="59" y="66" width="6" height="5" rx="1.5" />
        <rect x="71" y="66" width="6" height="5" rx="1.5" />
      </g>
      <path
        class="omp-nav-logo__play"
        d="M44 41 L59 50 L44 59 Z"
        stroke-width="4"
        stroke-linejoin="round"
      />
    </svg>
  );
}