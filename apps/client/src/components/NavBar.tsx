// Navigation bar (app shell plan Task 6). Renders the route table as
// buttons; layout (bottom bar / side bar / top rail) is owned by CSS via
// [data-omp-platform] selectors, so this component is platform-agnostic.
//
// Accessibility: aria-current="page" on the active item; the TV focus ring
// is applied through data-focused (styles.css/tv.css), never through
// hover (TV TZ: no hover). Labels come from the i18n catalog
// ('nav.<route-id>' keys); ROUTE_IDS is the single source of item order.

import { useEffect, useRef } from 'preact/hooks';
import type { RouteId } from '../navigation/router';
import { ROUTE_IDS } from '../navigation/router';
import type { Translate } from '../i18n/i18n';

export interface NavBarProps {
  route: RouteId;
  // Focus model index (-1 when nothing is focused); only rendered as a
  // ring on d-pad platforms (showFocus).
  focusIndex: number;
  showFocus: boolean;
  translate: Translate;
  onSelect(route: RouteId): void;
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
            data-focused={isFocused ? 'true' : undefined}
            onClick={() => {
              props.onSelect(id);
            }}
          >
            {props.translate('nav.' + id)}
          </button>
        );
      })}
    </nav>
  );
}