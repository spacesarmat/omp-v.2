// App shell (app shell plan Task 6). Replaces the <main /> placeholder
// once wired into App (Task 8): navigation (NavBar) + active screen +
// mobile FAB. Layout (bottom bar / side bar / top rail) is owned by CSS
// via [data-omp-platform]; this component owns input routing only.
//
// Input model per PlatformAdapter.input (platform.ts, decisions 1-2):
// - touch (mobile): taps; FAB "MOE" -> mine route.
// - pointer-keyboard (desktop): native Tab/Shift+Tab and Enter/Space on
//   the focused button; Escape = back.
// - d-pad (TV): ArrowLeft/Right move the focus ring (wrap), Enter opens
//   the focused item, Up/Down cycle the language on the Settings screen,
//   Escape = back. webOS Back button codes (8/461) are deferred to the TV
//   device verification slice (plan Task 6/risk).
//
// State: router and focus are pure stores (router.ts, focus.ts); Shell
// mirrors them into useState for rendering. The settings store is read
// per render for the current language; re-render on language change is
// driven by App recreating the translator (settings subscription).
//
// No unit tests (owner decision: no DOM test libraries); verification is
// typecheck + build + the Task 8 manual matrix.

import { useEffect, useState, useRef, useCallback } from 'preact/hooks';
import type { FocusModel } from '../navigation/focus';
import type { ContentFocusModel } from '../navigation/content-focus';
import type { FormFocusModel } from '../navigation/form-focus';
import type { RouteId, Router } from '../navigation/router';
import { ROUTE_IDS } from '../navigation/router';
import type { Platform, PlatformAdapter } from '../platform/platform';
import type { Language, SettingsStore } from '../settings/settings';
import type { Translate } from '../i18n/i18n';
import type { BackendServices } from '../services/backend';
import type { UserDataSyncServices } from '../services/userDataSync';
import type { TorrServerDiscovery } from '../services/torrserverDiscovery';
import { NavBar } from './NavBar';
import { StubScreen } from './StubScreen';
import { CatalogScreen } from './CatalogScreen';
import { SettingsScreen, LANGUAGES } from './SettingsScreen';
// Owner brand asset (same source of truth as the splash logo). The SVG
// carries its colors as literals (accent/logo tokens' values), so an
// <img> render is safe (no CSS-variable dependency — splash decision).
import logoUrl from '../assets/logo.svg';

// localStorage key for the TV nav collapse state (design B).
const NAV_COLLAPSE_KEY = 'omp.tv.nav.v1';
const LOGO_SVG_URL: string = logoUrl;

// Structural subset of KeyboardEvent: avoids coupling to Preact's JSX
// event type names (repo style: Splash.tsx uses inline handlers only).
interface KeyLikeEvent {
  key: string;
  preventDefault(): void;
}

export interface ShellProps {
  platform: Platform;
  adapter: PlatformAdapter;
  router: Router;
  focus: FocusModel;
  // Catalog content-focus scope (CodeRabbit finding, PR #18): d-pad
  // movement/activation inside the catalog screen, engaged on top of the
  // nav ring. Created once in App (stable identity, like the stores).
  contentFocus: ContentFocusModel;
  // Form focus scope (Greptile P1, PR #67): d-pad access to the login form
  // and the Settings account/backend sections on TV. Created once in App.
  formFocus: FormFocusModel;
  settings: SettingsStore;
  translate: Translate;
  services: BackendServices;
  // User-data sync service (ADR-030 app-wiring slice 2, design §6.4):
  // threaded through to SettingsScreen (export path, Task 13). Created once
  // in App; stable identity like the stores.
  sync: UserDataSyncServices;
  // TorrServer discovery wiring (ADR-033 slice): threaded to SettingsScreen
  // like sync; created once in App.
  torrserver: TorrServerDiscovery;
  onLoggedOut: () => void;
}

function handleKeyDown(
  props: ShellProps,
  event: KeyLikeEvent,
  logoutFlowActiveRef?: { current: boolean },
  navCollapse?: { collapsed: boolean; active: boolean; toggle(): void },
): void {
  // The splash overlay owns ALL input while it is mounted (initializing,
  // error, leaving). In the error state the retry button is focused, and
  // preventDefault() below would cancel the native click that calls
  // retry() - TV users could not restart initialization (CodeRabbit
  // finding, PR #14). Splash returns null once dismissed, so this live
  // query comes up empty afterwards and the shell handles keys again,
  // including while DOM focus sits on <body> (the listener stays
  // attached; it just stays inert behind the splash).
  if (document.querySelector('.omp-splash') !== null) {
    return;
  }
  if (props.adapter.input === 'd-pad') {
    // Catalog content-focus scope (CodeRabbit finding, PR #18): before
    // the navigation-only handler below, the catalog screen gives the d-pad
    // a content scope - Down engages it, arrows move focus through the
    // screen's buttons (tabs, retry, ...) and Enter activates them, so a
    // remote user can select Films/Series and retry a failed rail. Up from
    // the first element leaves the scope; while it is not engaged,
    // Left/Right and Enter keep their nav-ring behavior below.
    if (
      props.router.current() === 'catalog' &&
      props.contentFocus.handleKey(event.key)
    ) {
      event.preventDefault();
      return;
    }
    // Form focus scope (Greptile P1, PR #67): the login form and the
    // Settings account/backend sections own the d-pad while engaged - Down
    // engages, arrows move between controls, Enter activates, Up from the
    // first element returns to the nav ring.
    if (props.formFocus.handleKey(event.key)) {
      event.preventDefault();
      return;
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      // Nav collapse (design B, owner request 2026-12-25, refined after
      // live feedback «не расширяется»): Left folds the rail to icons /
      // unfolds it back. Gesture scope: (a) the FIRST nav item in any
      // state, or (b) any nav item while the rail is ALREADY collapsed
      // (icon-only cycling keeps Right; Left means «open»). Only while
      // the nav ring is the active scope and the logout flow is not
      // holding input; the ref is read at event time (fresh state).
      if (
        event.key === 'ArrowLeft' &&
        navCollapse &&
        navCollapse.active &&
        (props.focus.current() === 0 || navCollapse.collapsed) &&
        (logoutFlowActiveRef === undefined || !logoutFlowActiveRef.current)
      ) {
        event.preventDefault();
        navCollapse.toggle();
        return;
      }
      event.preventDefault();
      props.focus.move(event.key === 'ArrowRight' ? 1 : -1);
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      // TV content input (CodeRabbit finding, PR #14): the Settings screen
      // is the only screen with interactive content in the skeleton (the
      // ru/en language options), and before this a TV remote had no way to
      // reach them - Left/Right moved only the nav ring and Enter always
      // routed the ring. Up/Down now cycle the language directly; the
      // active option is highlighted via the --active class, so the change
      // is visible at once. Route/language are read from the stores
      // (props.router/settings), not React state, so this stays correct
      // under the attach-once window listener (no stale closure). A full
      // nav/content focus-scope model is a larger design decision and is
      // left to the TV device-verification slice.
      // Language-cycle gate (Greptile PR #69 round 2): while the logout
      // flow (drain -> warning -> backup overlay) is active, Up/Down
      // belongs to the overlay — it scrolls the backup <pre> — so the
      // saved language must not change behind it. Same ref-based gate as
      // Enter/Escape below (the window listener attaches once).
      if (
        props.router.current() === 'settings' &&
        (logoutFlowActiveRef === undefined || !logoutFlowActiveRef.current)
      ) {
        event.preventDefault();
        const current = props.settings.get().language;
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        const next =
          LANGUAGES[
            (LANGUAGES.indexOf(current) + delta + LANGUAGES.length) %
              LANGUAGES.length
          ];
        props.settings.set({ language: next });
      }
    } else if (event.key === 'Enter') {
      // preventDefault: a DOM-focused button would natively fire click on
      // Enter (default action), navigating to the DOM-focused button and
      // fighting the focus-ring target. The shell owns navigation here.
      event.preventDefault();
      const target = ROUTE_IDS[props.focus.current()];
      // Navigation gate (Greptile PR #69 finding): while the logout sync
      // flow is active, Enter must not leave Settings — the unpushed
      // warning would be lost on unmount. Read via the ref: the window
      // listener attaches once (deps are the stable stores only).
      if (
        target &&
        (logoutFlowActiveRef === undefined || !logoutFlowActiveRef.current)
      ) {
        props.router.go(target);
      }
    } else if (event.key === 'Escape') {
      if (logoutFlowActiveRef === undefined || !logoutFlowActiveRef.current) {
        props.router.back();
      }
    }
  } else if (props.adapter.input === 'pointer-keyboard') {
    // Tab/Shift+Tab focus movement and Enter/Space activation are native
    // button behavior; the shell only adds Escape = back.
    if (event.key === 'Escape') {
      // Navigation gate (Greptile PR #69 finding): same hold as above.
      if (logoutFlowActiveRef === undefined || !logoutFlowActiveRef.current) {
        props.router.back();
      }
    }
  }
  // touch (mobile): no keyboard handling in v1.
}

export function Shell(props: ShellProps) {
  const [route, setRoute] = useState<RouteId>(props.router.current());
  const [focusIndex, setFocusIndex] = useState<number>(props.focus.current());
  // True while the catalog content-focus scope owns the d-pad: the nav
  // ring must not show an identical ring on a button Enter no longer
  // activates (CodeRabbit finding, PR #18 second-round).
  const [contentEngaged, setContentEngaged] = useState(false);
  // True while the form focus scope owns the d-pad: the nav ring must not
  // show an identical ring on a control Enter no longer activates.
  const [formFocusEngaged, setFormFocusEngaged] = useState(false);

  // TV nav collapse (design B, owner request 2026-12-25): the left rail
  // folds to icon-only. Persisted in localStorage under omp.tv.nav.v1
  // (Chromium 53-safe try/catch — corrupted values fall back to expanded).
  const [navCollapsed, setNavCollapsed] = useState(function (): boolean {
    try {
      return localStorage.getItem(NAV_COLLAPSE_KEY) === 'collapsed';
    } catch (error) {
      void error;
      return false;
    }
  });
  function toggleNavCollapsed(): void {
    setNavCollapsed(function (prev: boolean): boolean {
      const next = !prev;
      try {
        localStorage.setItem(NAV_COLLAPSE_KEY, next ? 'collapsed' : 'expanded');
      } catch (error) {
        void error;
      }
      return next;
    });
  }
  // Logout-flow navigation gate (Greptile PR #69 finding): while
  // SettingsScreen runs the logout drain/unpushed-warning flow, ALL route
  // changes are held — leaving Settings mid-flow would unmount the flow
  // state and lose the 'unpushed' warning while the session stays signed
  // in. The ref mirrors the state for the attach-once window listener
  // (deps stay the stable stores only — do NOT add state to the deps).
  const [logoutFlowActive, setLogoutFlowActive] = useState(false);
  const logoutFlowActiveRef = useRef(false);
  // Stable header for Settings (CodeRabbit PR #69 round 4): SettingsScreen's
  // gate-release cleanup depends on this callback, so an inline arrow would
  // re-run that cleanup on every Shell re-render and drop the gate mid-flow.
  // The ref and state setter are stable for the shell lifetime.
  const onLogoutFlowChange = useCallback((active: boolean) => {
    logoutFlowActiveRef.current = active;
    setLogoutFlowActive(active);
  }, []);

  useEffect(() => {
    const unsubscribeRoute = props.router.subscribe(setRoute);
    const unsubscribeFocus = props.focus.subscribe(setFocusIndex);
    const unsubscribeFormFocus = props.formFocus.onEngagementChange(
      setFormFocusEngaged,
    );
    return () => {
      unsubscribeRoute();
      unsubscribeFocus();
      unsubscribeFormFocus();
    };
  }, [props.router, props.focus, props.formFocus]);

  // Leaving the catalog drops any content-scope engagement: the scope's
  // element list belongs to the catalog screen (CodeRabbit finding,
  // PR #18). The ring itself unmounts with the screen.
  useEffect(() => {
    if (route !== 'catalog') {
      props.contentFocus.reset();
    }
  }, [route, props.contentFocus]);

  // Leaving settings drops form-scope engagement: the controls are owned
  // by the screen that unmounts with the route.
  useEffect(() => {
    if (route !== 'settings') {
      props.formFocus.reset();
    }
  }, [route, props.formFocus]);

  // Track engagement so the nav ring hides while the content scope owns
  // the d-pad and returns when it disengages or resets (CodeRabbit
  // finding, PR #18 second-round).
  useEffect(() => {
    return props.contentFocus.onEngagementChange(setContentEngaged);
  }, [props.contentFocus]);

  // Key handling lives on window, not on the shell container: at start
  // (and on TV after load) DOM focus sits on <body>, and keydown events
  // there never bubble through .omp-shell - the manual TV matrix caught
  // dead arrow keys this way. A window listener receives every key
  // regardless of where focus is. (ruling, app shell plan Task 8)
  // Deps are the stable stores (created once in App; the adapter is
  // memoized there), so the listener attaches once and handleKeyDown's
  // closure reads only these stable references. (review finding)
  useEffect(() => {
    function onWindowKeyDown(event: KeyboardEvent) {
      handleKeyDown(props, event, logoutFlowActiveRef, {
        collapsed: navCollapseRef.current
          ? navCollapseRef.current.collapsed
          : false,
        active: navCollapseRef.current ? navCollapseRef.current.active : false,
        toggle: function (): void {
          if (navCollapseRef.current) {
            navCollapseRef.current.toggle();
          }
        },
      });
    }
    window.addEventListener('keydown', onWindowKeyDown);
    return () => {
      window.removeEventListener('keydown', onWindowKeyDown);
    };
  }, [props.adapter, props.router, props.focus, props.contentFocus]);

  // The nav ring shows only while navigation is the active scope: while
  // the catalog content scope is engaged, Enter activates the content
  // button, so an identical ring on the nav would lie (CodeRabbit
  // finding, PR #18 second-round).
  const showFocus =
    props.adapter.input === 'd-pad' && !contentEngaged && !formFocusEngaged;
  const language: Language = props.settings.get().language;

  // Nav-collapse controller for the attach-once window listener: the ref
  // is read at event time, so the closure never goes stale (same pattern
  // as logoutFlowActiveRef).
  const navCollapseRef = useRef<{
    collapsed: boolean;
    active: boolean;
    toggle(): void;
  } | null>(null);
  navCollapseRef.current = {
    collapsed: navCollapsed,
    active: showFocus,
    toggle: toggleNavCollapsed,
  };

  // TV nav status footer (design B, owner-approved 2026-12-25): server
  // URL, sync state and the short device id. Computed per render — the
  // status is informative, not live-updating (sync errors surface in
  // Settings); Chromium 53-safe string building (no template concat APIs
  // beyond slice, which exists).
  let navStatusLines: Array<string> | undefined;
  if (props.platform === 'tv') {
    navStatusLines = [];
    const baseUrl = props.services.config.get().baseUrl;
    if (baseUrl === '') {
      navStatusLines.push(props.translate('settings.server.sameHost'));
    } else {
      navStatusLines.push('omp-server: ' + baseUrl);
    }
    const syncError = props.sync.getSyncError();
    navStatusLines.push(
      syncError === null
        ? props.translate('nav.status.syncOk')
        : props.translate('nav.status.syncError'),
    );
    navStatusLines.push(
      props.translate('nav.status.device') + ': ' + props.services.deviceId.get().slice(0, 8),
    );
  }

  return (
    <div
      class="omp-shell"
      data-omp-nav={navCollapsed ? 'collapsed' : 'expanded'}
    >
      <NavBar
        route={route}
        focusIndex={focusIndex}
        showFocus={showFocus}
        translate={props.translate}
        brand={props.platform === 'tv'}
        collapsed={props.platform === 'tv' && navCollapsed}
        logoUrl={props.platform === 'tv' ? LOGO_SVG_URL : undefined}
        statusLines={navStatusLines}
        onSelect={(id: RouteId) => {
          // Navigation gate (Greptile PR #69 finding): hold route changes
          // while the logout sync flow is active.
          if (!logoutFlowActive) {
            props.router.go(id);
          }
        }}
      />
      {props.platform === 'mobile' && route !== 'catalog' && (
        <button
          type="button"
          class="omp-fab"
          onClick={() => {
            // Navigation gate (Greptile PR #69 finding): hold while the
            // logout sync flow is active.
            if (!logoutFlowActive) {
              props.router.go('mine');
            }
          }}
        >
          {props.translate('fab.mine')}
        </button>
      )}
      <main class="omp-main">
        {route === 'catalog' ? (
          <CatalogScreen
            translate={props.translate}
            settings={props.settings}
            onOpenSettings={() => {
              props.router.go('settings');
            }}
            onFocusListChanged={props.contentFocus.resync}
          />
        ) : route === 'settings' ? (
          <SettingsScreen
            settings={props.settings}
            language={language}
            translate={props.translate}
            services={props.services}
            sync={props.sync}
            platform={props.platform}
            onLoggedOut={props.onLoggedOut}
            onLogoutFlowChange={onLogoutFlowChange}
            formFocus={props.formFocus}
            torrserver={props.torrserver}
          />
        ) : (
          <StubScreen
            title={props.translate('nav.' + route)}
            body={props.translate('screen.stub')}
          />
        )}
      </main>
    </div>
  );
}