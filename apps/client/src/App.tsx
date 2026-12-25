// App (app shell plan Task 8): wires the skeleton together - platform
// (parsed by the host entry from ?platform=), settings store, router,
// focus model and translator. The splash overlay renders until init
// resolves; Shell is the shell behind it (replaces the former <main />
// placeholder). Splash and splash/phase.ts are untouched: the
// init: () => Promise<void> contract is preserved.

import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { Splash } from './components/Splash';
import { Shell } from './components/Shell';
import { createRouter, ROUTE_IDS } from './navigation/router';
import { createFocusModel } from './navigation/focus';
import {
  catalogContentButtons,
  createContentFocusModel,
  scrollContentButtonIntoView,
  scrollNavIntoView,
} from './navigation/content-focus';
import { createFormFocusModel } from './navigation/form-focus';
import type { Platform } from './platform/platform';
import { getAdapter } from './platform/platform';
import type { Language, SettingsStore } from './settings/settings';
import {
  createBrowserSettingsStore,
  createSettingsStore,
} from './settings/settings';
import { createTranslator } from './i18n/i18n';
import { APP_VERSION } from './version';
import { createBackendServices } from './services/backend';
import {
  createTorrServerDiscovery,
  type TorrServerDiscovery,
} from './services/torrserverDiscovery';
import {
  createUserDataSync,
  type UserDataSyncServices,
} from './services/userDataSync';
import { createBrowserStorage } from './session/sessionStore';
import { LoginScreen } from './components/LoginScreen';

export interface AppProps {
  // Parsed once by main.tsx (single source of truth, shared with the
  // [data-omp-platform] CSS gate) and passed down.
  platform: Platform;
}

// Phase-2 initialization seam (app shell plan Task 8). Step (1) - reading
// persisted settings from localStorage - happens synchronously in the
// store constructor (createBrowserSettingsStore) before the first render,
// so the splash does not need to await it. Step (2): resolve after the
// first frame; there is no network/async work in the skeleton (decision:
// no data yet; the 10 s splash timeout is unaffected).
function createAppInit(): () => Promise<void> {
  return () =>
    new Promise<void>((resolve) => {
      requestAnimationFrame(() => {
        resolve();
      });
    });
}

export function App(props: AppProps) {
  // Stores are created once per mount (lazy useState initializers); the
  // settings store persists to localStorage when available and degrades
  // to memory-only otherwise (settings.ts).
  const [settings] = useState<SettingsStore>(
    () => createBrowserSettingsStore() || createSettingsStore(),
  );
  const [language, setLanguage] = useState<Language>(
    () => settings.get().language,
  );
  const [router] = useState(() => createRouter());
  // The focus model wraps: the TV top rail loops (d-pad left/right);
  // desktop uses native Tab, mobile has no focus ring (Shell.showFocus).
  const [focus] = useState(() =>
    createFocusModel(ROUTE_IDS.length, { wrap: true }),
  );
  // Catalog content-focus scope (CodeRabbit finding, PR #18): d-pad
  // movement/activation inside the catalog screen on TV. The element
  // query resolves the catalog buttons at key time (the list is dynamic);
  // the scroll hook keeps the ringed button visible between the fixed
  // header/tabs and the bottom nav (second-round finding), and the
  // return-to-nav hook scrolls the nav back into view when the scope
  // disengages (third-round finding).
  const [contentFocus] = useState(() =>
    createContentFocusModel(
      catalogContentButtons,
      scrollContentButtonIntoView,
      scrollNavIntoView,
    ),
  );
  // Form focus scroll hook (CodeRabbit PR #79 SettingsScreen finding): the
  // settings list can extend below the TV viewport, and without a scroll
  // callback applyRing only changes data-tv-focus while the Shell
  // preventDefaults the arrows - a Remove button could be activated unseen.
  // scrollContentButtonIntoView reveals the ringed control in the actual
  // scroll container (TV: .omp-main pane; mobile/desktop: window) and is
  // Chromium-53-safe (scrollTop/scrollLeft, no Element.scrollBy).
  const [formFocus] = useState(() =>
    createFormFocusModel(() => [], scrollContentButtonIntoView),
  );
  const [init] = useState(createAppInit);
  const [services] = useState(() =>
    createBackendServices({
      platform: props.platform,
      storage: createBrowserStorage() || undefined,
    }),
  );
  // User-data sync (ADR-030 app-wiring slice 2, design §6.4): created once
  // per mount next to the backend services. createUserDataSync touches no
  // IndexedDB at creation (closure only); the default IDBFactory lookup
  // happens lazily at the first start() (userDataSync.ts).
  const [sync] = useState<UserDataSyncServices>(() =>
    createUserDataSync({ services }),
  );
  // TorrServer discovery wiring (ADR-033 slice): created once per mount
  // next to sync; the settings section renders it (task-4 pattern).
  const [torrserver] = useState<TorrServerDiscovery>(() =>
    createTorrServerDiscovery({
      services,
      storage: createBrowserStorage() || undefined,
      platform: props.platform,
    }),
  );
  const [loggedIn, setLoggedIn] = useState(
    () => services.session.get() !== null,
  );
  // True only for the first mount: distinguishes a returning session (already
  // logged in when the component mounts) from a fresh login (loggedIn flips
  // to true after login(), which already started registration). Prevents
  // double device registration (Greptile P2, PR #67).
  const isInitialMount = useRef(true);
  // loggedIn as of the last run of the fresh-login effect below (CodeRabbit
  // PR #69): initialized to the mount-time value, so a returning session
  // (already logged in at mount) shows NO false->true transition.
  const wasLoggedIn = useRef(loggedIn);

  // Startup retry: register the device for a returning session, then start
  // user-data sync. Runs only on initial mount so a fresh login - which
  // already started registration via login() - does not trigger a second
  // registration. Never blocks the splash and never fails the login
  // (spec §2).
  useEffect(() => {
    if (isInitialMount.current) {
      isInitialMount.current = false;
      if (loggedIn) {
        services
          .ensureDeviceRegistered()
          .then(() => {
            sync.start('app-start');
          })
          .catch(() => {
            // best-effort (slice-1 behaviour): a registration failure is
            // logged by the backend (getRegistrationError) and surfaced in
            // Settings; sync does not start - retry at the next start/login.
            console.error('[omp] device registration failed at startup');
          });
      }
      return;
    }
  }, [services, sync, loggedIn]);

  // Fresh login ONLY (loggedIn flips false -> true AFTER mount): start
  // user-data sync; login() already started registration and the service
  // waits for the gate itself. A RETURNING session must NOT start here: its
  // start is owned by the startup effect above, BEHIND
  // ensureDeviceRegistered() — after a reload loginRegistration is
  // undefined, so the service gate does not protect this path, and a
  // premature push would earn a durable DEVICE_UNKNOWN hold that nothing
  // releases (CodeRabbit PR #69). On mount wasLoggedIn.current === loggedIn,
  // so no fresh start fires for a returning session.
  useEffect(() => {
    const freshLogin = loggedIn && !wasLoggedIn.current;
    wasLoggedIn.current = loggedIn;
    if (freshLogin) {
      sync.start('account-login');
    }
  }, [sync, loggedIn]);

  // Language changes re-create the translator below, so every label
  // updates immediately (acceptance criterion 4).
  useEffect(() => {
    return settings.subscribe((state) => {
      setLanguage(state.language);
    });
  }, [settings]);

  const translate = useMemo(() => createTranslator(language), [language]);
  // Memoized so the adapter identity is stable across re-renders: Shell's
  // window-keydown listener depends on it (review finding).
  const adapter = useMemo(
    () => getAdapter(props.platform),
    [props.platform],
  );

  return (
    <>
      <Splash version={APP_VERSION} init={init} />
      {loggedIn ? (
        <Shell
          platform={props.platform}
          adapter={adapter}
          router={router}
          focus={focus}
          contentFocus={contentFocus}
          settings={settings}
          translate={translate}
          services={services}
          formFocus={formFocus}
          sync={sync}
          torrserver={torrserver}
          onLoggedOut={() => setLoggedIn(false)}
        />
      ) : (
        <LoginScreen
          services={services}
          translate={translate}
          onLoggedIn={() => setLoggedIn(true)}
          adapter={adapter}
        />
      )}
    </>
  );
}