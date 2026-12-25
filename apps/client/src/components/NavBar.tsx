// Navigation bar (app shell plan Task 6). Renders the route table as
// buttons; layout (bottom bar / side bar / top rail) is owned by CSS via
// [data-omp-platform] selectors, so this component is platform-agnostic.
//
// Icon nav (owner decision 2026-12-11): the mobile bottom bar shows
// inline-SVG icons (nav-icons.tsx) instead of text; the "Моё" item shows
// the app logo and keeps routing to 'mine'. Every button renders both the
// icon and the label span: mobile CSS hides the label (the button
// aria-label carries the name), desktop/tv overrides restore the text.
//
// Accessibility: aria-current="page" on the active item; the TV focus ring
// is applied through data-focused (styles.css/tv.css), never through
// hover (TV TZ: no hover). Labels come from the i18n catalog
// ('nav.<route-id>' keys); ROUTE_IDS is the single source of item order.

import { useEffect, useRef } from 'preact/hooks';
import type { RouteId } from '../navigation/router';
import { ROUTE_IDS } from '../navigation/router';
import type { Translate } from '../i18n/i18n';
import {
  AppLogoNavIcon,
  CatalogNavIcon,
  NewReleasesNavIcon,
  RemoteNavIcon,
  SettingsNavIcon,
} from './nav-icons';

export interface NavBarProps {
  route: RouteId;
  // Focus model index (-1 when nothing is focused); only rendered as a
  // ring on d-pad platforms (showFocus).
  focusIndex: number;
  showFocus: boolean;
  translate: Translate;
  onSelect(route: RouteId): void;
  // TV (design B, owner-approved 2026-12-25): the left nav column renders
  // a brand header and a device/server status footer; hidden on other
  // platforms (the block is display:none outside [data-omp-platform=tv]
  // in tv.css). Undefined on mobile/desktop — no markup change there.
  brand?: boolean;
  statusLines?: Array<string>;
  // TV collapsed rail (owner request 2026-12-25): icon-only column; the
  // labels/status hide through [data-omp-nav] CSS. Undefined elsewhere.
  collapsed?: boolean;
  // App logo asset (owner brand asset, same file as the splash).
  logoUrl?: string;
}

// Icon per route (owner decision 2026-12-11). The "Моё" item shows the
// app logo; the route id stays 'mine' (the logo is its nav representation,
// not a separate destination).
function navIcon(id: RouteId) {
  if (id === 'catalog') {
    return <CatalogNavIcon />;
  }
  if (id === 'new') {
    return <NewReleasesNavIcon />;
  }
  if (id === 'mine') {
    return <AppLogoNavIcon />;
  }
  if (id === 'remote') {
    return <RemoteNavIcon />;
  }
  return <SettingsNavIcon />;
}

export function NavBar(props: NavBarProps) {
  // Focus management (brief: "ref on the active item on route change"):
  // when the route changes, DOM focus follows the active nav item so
  // keyboard/remote users never lose their place. The first render is
  // skipped: initial focus stays with the document (splash owns the first
  // frame), Tab from <body> reaches the first item anyway.
  const itemRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const firstRender = useRef(true);
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    const active = itemRefs.current[props.route];
    if (active) {
      active.focus();
    }
  }, [props.route]);

  return (
    <nav class="omp-nav" aria-label={props.translate('nav.label')}>
      {props.brand ? (
        <div class="omp-nav__brand">
          {props.logoUrl ? (
            <img
              class="omp-nav__brand-logo"
              src={props.logoUrl}
              alt=""
              aria-hidden="true"
            />
          ) : null}
          <span class="omp-nav__brand-name">OMP</span>
          <span class="omp-nav__brand-accent">▶</span>
        </div>
      ) : null}
      {ROUTE_IDS.map((id, index) => {
        const isActive = id === props.route;
        const isFocused = props.showFocus && index === props.focusIndex;
        return (
          <button
            type="button"
            key={id}
            ref={(el) => {
              itemRefs.current[id] = el;
            }}
            class={
              isActive
                ? 'omp-nav__item omp-nav__item--active'
                : 'omp-nav__item'
            }
            aria-current={isActive ? 'page' : undefined}
            // The visible label is hidden on mobile (icon nav), and
            // display:none text is invisible to assistive tech too, so
            // the button carries the name explicitly.
            aria-label={props.translate('nav.' + id)}
            data-focused={isFocused ? 'true' : undefined}
            onClick={() => {
              props.onSelect(id);
            }}
          >
            {navIcon(id)}
            <span class="omp-nav__label">{props.translate('nav.' + id)}</span>
          </button>
        );
      })}
      {props.statusLines !== undefined && props.statusLines.length > 0 ? (
        <div class="omp-nav__status">
          {props.statusLines.map((line, i) => (
            <div class="omp-nav__status-line" key={i}>
              {line}
            </div>
          ))}
        </div>
      ) : null}
    </nav>
  );
}