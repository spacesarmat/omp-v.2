/**
 * App shell - UI flow from the Penpot «OMP Mobile» boards (2026-12-25):
 * Splash (logo only) -> gate decision -> Home / TorrServer; the auth modal
 * opens for instances that need a key. Backend wiring (mDNS bridge,
 * TorrServer connect, account binding) is separate tasks.
 * Task 14: the App composition root wires discovery (createWiredMobileDiscovery
 * + the task 9 mDNS provider), backend-auth (createBackendAuth) and the WiFi
 * bindings (createNetworkBindings), and subscribes to SSID changes: every
 * change goes through the trailing-edge debouncer into resolveNetworkSwitch
 * (task 7 truth table) - `auto-switch` selects the bound source and opens
 * Home, `show-screen` opens the TorrServer screen (fail-closed). Device smoke
 * (plan R15) stays reachable in __DEV__ builds only.
 * Task 16 (final wiring, spec §6): the splash timer feeds the startup gate -
 * active source set -> optimistic Home + background probe that re-decides via
 * decideGate; engine enabled+healthy -> Home; otherwise the TorrServer screen.
 * The local-engine stack (createAppEngine + createLocalEngineControl) is built
 * once here and injected into the screen; the Keystore SecretStore is injected
 * non-optionally (task 8 carry); the Home «Настройки» tab entry re-opens the
 * TorrServer screen (spec §6: always reachable from Home). Parsers+billing
 * (spec 2026-12-26 §5.4): the Wiring bundle carries the omp-billing client
 * (open parsers registry, hardcoded base URL per owner decision); the preload
 * effect fetches the registry once - fail-safe, no UI consumer yet (parser
 * search = separate ТЗ).
 * Plan 2026-12-29 (Task 5): the favorites store is seeded from the storage
 * seam at mount (initFavorites, fire-and-forget) so hearts and «Моё» are
 * live from app start.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BackHandler, Platform, Pressable, Text, View } from 'react-native';
import type { SecretStore } from '@omp/torrserver';
import { createUserDataTransport } from '@omp/userdata-transport';
import { AuthModal } from '../ui/AuthModal';
import { LocalTransferModal } from '../ui/LocalTransferModal';
import { HomeScreen } from '../ui/HomeScreen';
import { SplashScreen } from '../ui/SplashScreen';
import { TorrServerScreen } from '../ui/TorrServerScreen';
import { PlayerSpikeScreen } from '../ui/PlayerSpikeScreen';
import { colors } from '../ui/tokens';
import { createAppStorage } from '../data/app-storage';
import { createFetchPort } from '../services/userData/fetchPort';
import { recoverAfterFailedLogout } from '../services/userData/logoutRecovery';
import { createSessionBoundTransport } from '../services/userData/sessionTransport';
import type { MobileUserDataServices } from '../services/userData/userData';
import type {
  LocalTransferPrompt,
} from '../services/localTransfer';
import { getCurrentSsid, watchSsid, type SsidWatcher } from '../platform/wifi';
import type { StorageLike } from '../services/backendAuth';
import {
  BACKEND_BASE_URL_KEY,
  SESSION_RESET_KEY,
  createBackendAuth,
  type BackendAuth,
} from '../services/backendAuth';
import { createBillingClient, type BillingClient } from '../services/billing';
import { errorTag } from '../services/errorTag';
import { initFavorites, STORAGE_KEY as FAVORITES_STORAGE_KEY } from '../services/favorites';
import { initHistory, STORAGE_KEY as HISTORY_STORAGE_KEY } from '../services/history';
import { writeHandoffSelection, type HandoffSelectionRef } from '../services/handoffSelection';
import {
  NETWORK_BINDINGS_KEY,
  createNetworkBindings,
  type NetworkBindings,
} from '../services/networkBindings';
import { createSwitchDebouncer, resolveNetworkSwitch } from '../services/networkSwitch';
import {
  TORRSERVER_ACTIVE_STORAGE_KEY,
  TORRSERVER_SOURCES_STORAGE_KEY,
  createWiredMobileDiscovery,
  type MobileDiscovery,
} from '../services/torrserverDiscovery';
import { planStartupGate, runPostProbeGate } from '../services/torrserverGate';
import { saveCredentialsAndRetry } from '../services/torrserverTrustFlow';
import {
  runLifecycleSmoke,
  runRestoreSmoke,
  runSustainedSmoke,
  type SmokeReport,
} from './device-smoke';
import {
  createAppEngine,
  createLocalEngineControl,
  readLocalEngineState,
  type AppEngine,
} from './engine';

type Screen = 'splash' | 'torr' | 'home';

interface AuthTarget {
  sourceId: string;
  label: string;
}

/** Task 14 composition bundle shared by the screen props and the SSID
 * resolver: backend-auth client, WiFi bindings, the wired discovery and the
 * omp-billing client (parsers+billing spec §5.4; open registry, no storage/
 * secrets seam needed). */
interface Wiring {
  auth: BackendAuth;
  bindings: NetworkBindings;
  discovery: MobileDiscovery;
  billing: BillingClient;
  userData: MobileUserDataServices;
  storage: StorageLike;
  deviceName?: string;
}

export function App() {
  const [screen, setScreen] = useState<Screen>('splash');
  const [authTarget, setAuthTarget] = useState<AuthTarget | null>(null);
  const [report, setReport] = useState<SmokeReport | null>(null);
  const [smokeRunning, setSmokeRunning] = useState(false);
  // CodeRabbit PR #106: permanent device_account_conflict pauses sync; the
  // TorrServer screen shows the notice while the user stays signed in.
  const [deviceAccountConflict, setDeviceAccountConflict] = useState(false);
  // Greptile PR #106: unsubscribe handle for the conflict state listener.
  const conflictUnsubRef = useRef<(() => void) | undefined>(undefined);
  // WP6: local-to-account transfer prompt and its service subscription.
  const [transferPrompt, setTransferPrompt] = useState<LocalTransferPrompt | null>(null);
  const transferUnsubRef = useRef<(() => void) | undefined>(undefined);
  // Dev-only smoke row is hidden by default; long-press on the Home header
  // logo reveals it (owner design request: no debug text over the header).
  const [devToolsVisible, setDevToolsVisible] = useState(false);
  // Dev-only player spike (ADR-038): opened by the dev row or an adb intent
  // extra (ompPlayerUrl) so the Verification Plan can run on device.
  const [playerSpike, setPlayerSpike] = useState(false);

  useEffect(() => {
    if (!__DEV__) return;
    void import('../platform/player')
      .then((mod) => mod.getPlayerLaunchConfig())
      .then((cfg) => {
        if (cfg.url) setPlayerSpike(true);
      })
      .catch(() => undefined);
  }, []);

  // Task 16: mirror of the current screen for the async startup gate - the
  // gate must not clobber a navigation the SSID resolver already made while
  // its probe was in flight.
  const screenRef = useRef<Screen>('splash');
  screenRef.current = screen;

  // Task 16 reviewer fix: navigation generation - EVERY navigation (SSID
  // resolver runs and gate navigations) bumps it. The startup gate applies
  // its post-probe downgrade only while the generation is unchanged since
  // the optimistic entry, so a resolver auto-switch landing mid-probe is
  // never clobbered by a stale verdict for the old active source.
  const navGenRef = useRef(0);
  // Owner 2026-12-29: hardware Back on the TorrServer screen returns to Home
  // only when Home was already shown in this session (e.g. opened from
  // «Настройки»); on the first-launch gate the system default applies.
  const homeVisitedRef = useRef(false);
  // Owner 2026-12-29: tab HomeScreen opens on next mount (Back from TorrServer
  // returns to «Каталог»; other navigations keep the default tab).
  const [homeStartTab, setHomeStartTab] = useState<string | undefined>(undefined);
  function navigate(next: Screen, homeTab?: string) {
    navGenRef.current += 1;
    if (next === 'home') {
      homeVisitedRef.current = true;
    }
    setHomeStartTab(next === 'home' ? homeTab : undefined);
    setScreen(next);
  }

  useEffect(() => {
    if (screen !== 'torr' || !homeVisitedRef.current) {
      return undefined;
    }
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      navigate('home', 'Каталог');
      return true;
    });
    return () => sub.remove();
  }, [screen]);

  // Task 16: the local-engine stack is built once at mount (construction is
  // side-effect free - initialize/start stay explicit user actions, ADR-018
  // §9) and shared by the screen control (task 15 prop) and the startup gate.
  const [engine] = useState<AppEngine>(() => createAppEngine());
  const [localEngine] = useState(() => createLocalEngineControl(engine));

  // Greptile PR #92 P1 (r2): the user's LATEST handoff selection ('local' |
  // HTTP sourceId | null), App-owned so the choice survives screen switches.
  // TorrServerScreen writes its selections into it (engine select / HTTP
  // select / mount seed) and the catalog detail screen reads the target from
  // it (services/handoffSelection.ts) - engine state alone over-blocks (the
  // r2 defect: engine-then-HTTP selection must hand off to the HTTP source).
  // CodeRabbit PR #92 follow-up (sticky invalidation): every write goes
  // through writeHandoffSelection, which advances the ref's generation so an
  // in-flight catalog handoff is invalidated by ANY selection change (including
  // an SSID auto-switch A -> B -> A round-trip below), never just by a value
  // change. useMemo (not useRef): the seam IS the { current, generation }
  // object itself, stable for the app lifetime ([] deps).
  const selectionRef = useMemo<HandoffSelectionRef>(
    () => ({ current: null, generation: 0 }),
    [],
  );

  // Task 13 wiring seams (the task 16 composition root may replace the
  // internals): lazy + cached, so App loads without the platform secure store
  // (react-native-keychain) and the credential/trust flows never dead-end
  // silently. Task 14 adds the bindings key to the storage preload.
  const storageRef = useRef<StorageLike | null>(null);
  const secretsRef = useRef<SecretStore | null>(null);
  // CodeRabbit PR #85: in-flight promise memoization - the construction
  // promise is cached BEFORE the first await, so concurrent callers (screen
  // props, wiring preload, startup gate) share ONE construction instead of
  // double-building the storage adapter / secure store. The slot is cleared
  // when the promise settles, so a failed attempt stays retryable.
  const storagePromiseRef = useRef<Promise<StorageLike> | null>(null);
  const secretsPromiseRef = useRef<Promise<SecretStore> | null>(null);

  const ensureStorage = useCallback((): Promise<StorageLike> => {
    if (storageRef.current !== null) return Promise.resolve(storageRef.current);
    if (storagePromiseRef.current !== null) return storagePromiseRef.current;
    const promise = createAppStorage([
      TORRSERVER_SOURCES_STORAGE_KEY,
      TORRSERVER_ACTIVE_STORAGE_KEY,
      NETWORK_BINDINGS_KEY,
      // Greptile PR #85 F9: the backend URL must be preloaded, otherwise the
      // synchronous adapter reads it as "nothing stored" on first access and
      // the auth flow loses a previously saved URL.
      BACKEND_BASE_URL_KEY,
      // Greptile PR #106 P1: the session reset marker must survive a restart
      // so a failed logout delete blocks credential restoration.
      SESSION_RESET_KEY,
      // Device smoke: preload favorites so initFavorites finds the persisted
      // list on restart (getItem is memory-only; writes DO reach AsyncStorage).
      FAVORITES_STORAGE_KEY,
      // Owner 2026-12-30: same for the local watch history («Продолжить»).
      HISTORY_STORAGE_KEY,
    ])
      .then((storage) => {
        storageRef.current = storage;
        return storage;
      })
      .finally(() => {
        storagePromiseRef.current = null;
      });
    storagePromiseRef.current = promise;
    return promise;
  }, []);

  const ensureSecrets = useCallback((): Promise<SecretStore> => {
    if (secretsRef.current !== null) return Promise.resolve(secretsRef.current);
    if (secretsPromiseRef.current !== null) return secretsPromiseRef.current;
    const promise = (async () => {
      const { createSecureSecretStore } = await import('../platform/secureStore');
      const secrets = await createSecureSecretStore();
      secretsRef.current = secrets;
      return secrets;
    })().finally(() => {
      secretsPromiseRef.current = null;
    });
    secretsPromiseRef.current = promise;
    return promise;
  }, []);

  // Task 14 composition: one lazily-built bundle shared by the screen props
  // (discovery/auth/bindings) and the SSID auto-switch resolver. The mDNS
  // provider (task 9) slots in as an extra provider; the dynamic import keeps
  // react-native-keychain out of the load path until first use.
  const wiringRef = useRef<Wiring | null>(null);
  const [wiring, setWiring] = useState<Wiring | null>(null);
  // CodeRabbit PR #85: same in-flight memoization as the storage/secrets
  // seams - the screen props, the preload effect and the startup gate can
  // all call ensureWiring concurrently on first render.
  const wiringPromiseRef = useRef<Promise<Wiring> | null>(null);

  const ensureWiring = useCallback((): Promise<Wiring> => {
    if (wiringRef.current !== null) return Promise.resolve(wiringRef.current);
    if (wiringPromiseRef.current !== null) return wiringPromiseRef.current;
    const promise = (async (): Promise<Wiring> => {
      const [storage, secrets] = await Promise.all([ensureStorage(), ensureSecrets()]);
      // Task 16 carry (task 8 review): the Keystore SecretStore is injected
      // NON-OPTIONALLY; the defensive assert keeps the discovery factory's
      // in-memory fallback (tests / unwired slices only) from ever activating
      // in the composition root - a missing secure store fails the wiring
      // (fail-closed TorrServer screen) instead of downgrading silently.
      if (!secrets) throw new Error('secure secret store unavailable');
      const auth = createBackendAuth(storage, secrets);
      const bindings = createNetworkBindings(storage);
      // WP4 userdata composition root: op-sqlite driver + CSPRNG + transport
      // client; opened lazily per container by start()/login/logout.
      const [
        { createOpSqliteDriver },
        { createOpSqliteRandomSource },
        { createMobileUserData },
      ] = await Promise.all([
        import('../platform/sqlite/opSqliteDriver'),
        import('../platform/sqlite/randomSource'),
        import('../services/userData/userData'),
      ]);
      const randomSource = createOpSqliteRandomSource();
      const constants = Platform.constants as { Model?: unknown } | undefined;
      const deviceName =
        typeof constants?.Model === 'string' && constants.Model.trim() !== ''
          ? constants.Model.trim()
          : undefined;
      const userDataTransport = createUserDataTransport({
        // CodeRabbit PR #106: the port re-checks the token synchronously with
        // the URL read, so a token resolved before a URL change never travels
        // to the new backend.
        port: createFetchPort({
          getBaseUrl: () => auth.getBaseUrl(),
          getToken: () => auth.getSession()?.token ?? null,
        }),
        getToken: () => auth.getSession()?.token ?? null,
      });
      const userData = createMobileUserData({
        auth,
        transport: userDataTransport,
        // CodeRabbit PR #106: each SyncEngine gets a transport bound to the
        // session and backend URL it was created for.
        createTransport: (binding) => createSessionBoundTransport(auth, binding),
        driver: createOpSqliteDriver(),
        secrets,
        randomSource,
        platform: Platform.OS,
        deviceName,
      });
      // Parsers+billing spec §5.4: the open registry needs no storage/secrets
      // seam (owner decision: open access); the client is stateless.
      const billing = createBillingClient();
      const { createNsdProvider } = await import('../platform/nsd');
      const discovery = await createWiredMobileDiscovery({
        auth,
        storage,
        secrets,
        extraProviders: [createNsdProvider()],
        // Greptile PR #85 F3/F13: bounded 2 s announcement window per manual
        // refresh (ADR-018) - late mDNS/NsdManager announcements are polled,
        // and the service stops the providers when the window ends.
        announcementWindowMs: 2000,
      });
      const wired: Wiring = {
        auth,
        bindings,
        discovery,
        billing,
        userData,
        storage,
        ...(deviceName !== undefined ? { deviceName } : {}),
      };
      wiringRef.current = wired;
      return wired;
    })().finally(() => {
      wiringPromiseRef.current = null;
    });
    wiringPromiseRef.current = promise;
    return promise;
  }, [ensureStorage, ensureSecrets]);

  // Plan 2026-12-29 (Task 5 senior scope carry): seed the favorites store
  // from the App storage seam (Task 1 initFavorites) so heart seeding and
  // the «Моё» tab are live from app start. Fire-and-forget with a tag-only
  // catch (ADR-023); the once-ref keeps StrictMode/re-renders from re-seeding
  // mid-session. History (WP5) lives in SQLite and is seeded below after the
  // wiring resolves.
  const favoritesInitRef = useRef(false);
  useEffect(() => {
    if (favoritesInitRef.current) return;
    favoritesInitRef.current = true;
    void ensureStorage()
      .then((storage) => initFavorites(storage))
      .catch((error) => {
        console.warn('[omp] favorites init failed:', errorTag(error));
      });
  }, [ensureStorage]);

  // WP5: import omp.history.v1 into the local SQLite container and seed the
  // history facade from it. Runs once; the migration is idempotent and
  // retries a failed legacy preload through AppStorage.retryRead.
  const historyInitRef = useRef(false);
  useEffect(() => {
    if (historyInitRef.current) return;
    historyInitRef.current = true;
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let retryDelayMs = 1000;
    const startHistoryInit = (): void => {
      void ensureWiring()
        .then(async (wired) => {
          if (cancelled) return;
          const store = await wired.userData.getLocalHistoryStore();
          if (cancelled) return;
          const removeLegacyKey = async (): Promise<void> => {
            if (wired.storage.removeItemAsync === undefined) {
              throw new Error('removeItemAsync unavailable');
            }
            await wired.storage.removeItemAsync(HISTORY_STORAGE_KEY);
          };
          await initHistory({
            storage: wired.storage,
            store,
            ...(wired.deviceName !== undefined
              ? { deviceName: wired.deviceName }
              : {}),
            deleteLegacyKey: removeLegacyKey,
          });
        })
        .catch((error) => {
          console.warn('[omp] history init failed:', errorTag(error));
          if (cancelled) return;
          retryTimer = setTimeout(() => {
            retryDelayMs = Math.min(retryDelayMs * 2, 30000);
            startHistoryInit();
          }, retryDelayMs);
        });
    };
    startHistoryInit();
    return () => {
      cancelled = true;
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      historyInitRef.current = false;
    };
  }, [ensureWiring]);

  // Preload the wiring so the screen sections activate; a failure (e.g. the
  // platform secure store is unavailable) leaves the screen inert - the
  // binding/auto-switch paths stay fail-closed (TorrServer screen shown).
  useEffect(() => {
    let cancelled = false;
    void ensureWiring()
      .then(async (wired) => {
        if (cancelled) {
          // CodeRabbit PR #106: wiring resolved after unmount - do not start
          // timers/DB handles; dispose the completed service instead.
          wired.discovery.service.stop();
          void wired.userData.dispose();
          return;
        }
        setWiring(wired);
        // Greptile PR #106: follow the service's conflict state so a conflict
        // from an automatic retry also reaches the TorrServer notice.
        conflictUnsubRef.current?.();
        conflictUnsubRef.current =
          wired.userData.onDeviceAccountConflictChange(
            setDeviceAccountConflict,
          );
        setDeviceAccountConflict(wired.userData.hasDeviceAccountConflict());
        // WP6: transfer prompt updates arrive after a successful account
        // bootstrap/pull, profile creation, reconciliation or cleanup.
        transferUnsubRef.current?.();
        transferUnsubRef.current = wired.userData.onLocalTransferPromptChange(
          setTransferPrompt,
        );
        setTransferPrompt(wired.userData.getLocalTransferPrompt());
        // App-start trigger: restores the session (auth.init) and opens the
        // local container or the account container with SyncEngine.
        wired.userData.start('app-start');
        // Parsers+billing spec §5.4: one-shot open registry preload through
        // the billing client. No parsers UI section here (parser search =
        // separate ТЗ, owner decision) - the preload only proves the connect
        // works and is verifiable. getParsers() is fail-safe (null on any
        // failure, never throws; the client logs code/name tags itself), the
        // catch below is a defensive net for unexpected errors (same
        // hygiene as the wiring preload log).
        try {
          await wired.billing.getParsers();
        } catch (error) {
          console.warn('[omp] billing parsers preload failed:', errorTag(error));
        }
      })
      .catch((error) => {
        // fail-safe: sections stay hidden. Task 16 carry (task 13 review
        // (6)): the swallowed failure is logged as a code/name ONLY (never
        // request data / credentials-adjacent message text).
        console.warn('[omp] wiring preload failed:', errorTag(error));
      });
    return () => {
      cancelled = true;
      conflictUnsubRef.current?.();
      conflictUnsubRef.current = undefined;
      transferUnsubRef.current?.();
      transferUnsubRef.current = undefined;
      // Greptile PR #85 F13: teardown safety net - the wired discovery service
      // must not keep providers browsing after unmount (the windowed refresh
      // already stops them at window end; this covers a mid-window unmount).
      wiringRef.current?.discovery.service.stop();
      void wiringRef.current?.userData.dispose();
    };
  }, [ensureWiring]);

  // Task 16 carry (task 14 review (2)): overlapping resolver runs (a second
  // SSID change landing while the first resolveNetworkSwitch cycle is still
  // awaiting) must not both navigate - every run carries a generation number;
  // only the newest run may touch the screen. Swallowed failures are logged
  // as a code/name only (carry, task 13 review (6)).
  // CodeRabbit PR #85: declared above the SSID effect - the generation is
  // advanced by the RAW watcher callback (event time), not by the debounced
  // run (fire time).
  const switchGenRef = useRef(0);
  // CodeRabbit PR #85: user-selection generation - every explicit user select
  // (screen onSelect -> onUserSelect prop) advances it. The SSID resolver
  // captures it at start and re-checks before committing its source selection
  // and before navigating, so a resolver probing a bound source cannot
  // overwrite a newer explicit selection.
  const selectionGenRef = useRef(0);
  function onUserSelect(): void {
    selectionGenRef.current += 1;
  }
  // CodeRabbit PR #85: auth-attempt generation - Cancel and target
  // replacement advance it; a successful submit re-checks it before clearing
  // authTarget or navigating Home, so a late success for a cancelled/replaced
  // target cannot close the newer modal or open Home for the wrong source.
  const authGenRef = useRef(0);

  // Task 14: SSID listener -> debounced auto-switch (task 7 truth table).
  // `auto-switch` selects the bound source and opens Home; `show-screen`
  // opens the TorrServer screen; `keep` is a no-op. The debouncer swallows a
  // rejected run and dispose() clears a pending switch at teardown (task 7
  // review carry); the watcher unsubscribe races the permission grant.
  const [currentSsid, setCurrentSsid] = useState<string | null | undefined>(undefined);

  useEffect(() => {
    const debounced = createSwitchDebouncer(1500);
    let watcher: SsidWatcher | null = null;
    let cancelled = false;
    void (async () => {
      const ssid = await getCurrentSsid();
      if (cancelled) return;
      setCurrentSsid(ssid);
      watcher = watchSsid((next) => {
        if (cancelled) return;
        setCurrentSsid(next);
        // CodeRabbit PR #85: advance the switch generation as soon as the
        // event arrives - during the 1500 ms debounce the previous resolver
        // must already be stale (a disconnect landing mid-probe must not
        // select the old source); the delayed run carries the captured
        // generation.
        const generation = ++switchGenRef.current;
        debounced(() => onSsidChange(next, generation));
      });
    })();
    return () => {
      cancelled = true;
      // CodeRabbit PR #85: invalidate any pending debounced run at teardown.
      switchGenRef.current += 1;
      watcher?.stop();
      debounced.dispose();
    };
  }, []);

  async function onSsidChange(ssid: string | null, generation: number): Promise<void> {
    const selectionGen = selectionGenRef.current;
    try {
      const { bindings, discovery } = await ensureWiring();
      const action = await resolveNetworkSwitch({ ssid, bindings, discovery });
      if (generation !== switchGenRef.current) return;
      if (action.kind === 'auto-switch') {
        // CodeRabbit PR #85: a user selection landing after the resolver
        // started supersedes this run - do not overwrite it with the bound
        // source (the check after select() cannot undo the write).
        if (selectionGenRef.current !== selectionGen) return;
        await discovery.select(action.sourceId);
        if (selectionGenRef.current !== selectionGen) return;
        if (generation !== switchGenRef.current) return;
        // Greptile PR #92 P1 (r2): the auto-switched source is now the latest
        // selection - recorded only after BOTH rechecks passed, so a newer
        // explicit selection is never overwritten. CodeRabbit PR #92
        // follow-up: written via writeHandoffSelection so the sticky
        // generation advances and any in-flight handoff sees this change.
        writeHandoffSelection(selectionRef, action.sourceId);
        navigate('home');
      } else if (action.kind === 'show-screen') {
        navigate('torr');
      }
    } catch (error) {
      if (generation !== switchGenRef.current) return;
      // Fail-closed: a wiring/probe failure falls back to the TorrServer
      // screen (resolveNetworkSwitch already catches internally; this guards
      // the wiring resolution itself).
      console.warn('[omp] ssid switch failed:', errorTag(error));
      navigate('torr');
    }
  }

  // AuthModal submit (task 13): store credentials through the SecretStore
  // (secretRef only in persistence) and retry the connection; the modal
  // closes only on success (ADR-018: explicit user action).
  async function onAuthSubmit(username: string, password: string): Promise<boolean> {
    if (authTarget === null) return false;
    // CodeRabbit PR #85: capture the attempt generation - Cancel or a target
    // replacement during the pending submit supersedes this run.
    const generation = authGenRef.current;
    try {
      const [storage, secrets] = await Promise.all([ensureStorage(), ensureSecrets()]);
      const { createTrustFlowPlatform } = await import('../platform/trustFlowPlatform');
      const outcome = await saveCredentialsAndRetry(
        { storage, secrets, platform: createTrustFlowPlatform(secrets) },
        authTarget.sourceId,
        username,
        password,
      );
      if (outcome.status !== 'connected') return false;
      // Stale attempt (cancelled / replaced): the newer modal owns the target -
      // do not clear it and do not open Home for this source.
      if (generation !== authGenRef.current) return false;
      setAuthTarget(null);
      // Greptile PR #85 F6: navigate() bumps the generation so a late SSID-
      // resolver verdict cannot clobber this screen with a stale gate result.
      navigate('home');
      return true;
    } catch (error) {
      // Task 16 carry (task 13 review (6)): the modal stays open on failure;
      // the swallowed error is logged as a code/name ONLY (never the message -
      // request data / credentials-adjacent context, ADR-023 hygiene).
      console.warn('[omp] auth submit failed:', errorTag(error));
      return false;
    }
  }

  // Task 16 startup gate (spec §6, task 4 decideGate + planStartupGate):
  // splash (1800 ms logo) -> gate decision. Active source set -> optimistic
  // Home IMMEDIATELY (the probe must not block the first frame) + background
  // /echo probe that re-decides via decideGate (unreachable -> TorrServer
  // screen, fail-closed); engine enabled+healthy (no active source) -> Home;
  // otherwise -> TorrServer screen. The effect runs once per mount (deps are
  // stable); `cancelled` only flips at unmount so the background re-decision
  // still applies after the optimistic entry changed the screen. Reviewer
  // fix: every gate navigation is guarded by the navGenRef baseline - a
  // competing navigation (SSID resolver auto-switch landing while the probe
  // is in flight) bumps the generation, and the stale verdict becomes a
  // no-op instead of clobbering the resolver's screen.
  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      if (cancelled) return;
      let baseline = navGenRef.current;
      void (async () => {
        try {
          if (screenRef.current !== 'splash') return; // resolver won the race
          const [storage, engineState] = await Promise.all([
            ensureStorage(),
            readLocalEngineState(engine),
          ]);
          const activeId = storage.getItem(TORRSERVER_ACTIVE_STORAGE_KEY);
          const { discovery } = await ensureWiring();
          const active =
            activeId === null || activeId === '' ? undefined : await discovery.getActive();
          const plan = planStartupGate(active, engineState);
          if (navGenRef.current !== baseline) return; // resolver won the race
          if (plan === 'screen') {
            navigate('torr');
            return;
          }
          // Optimistic Home entry (spec §6: probe never blocks the first
          // frame); 'home' means the engine was already ready - no probe.
          navigate('home');
          baseline = navGenRef.current;
          if (plan === 'home' || active === undefined) return;
          await runPostProbeGate({
            probe: discovery.probeAll().then((results) => {
              const verdict = results[active.sourceId];
              // Probe verdict mapping: only 'ok' counts as reachable (task 7
              // parity); a missing verdict reads as no probe (fail-closed).
              return verdict === undefined ? undefined : { reachable: verdict === 'ok' };
            }),
            activeSource: active,
            localEngine: engineState,
            // Guard: apply the verdict only while no competing navigation
            // landed since the optimistic entry.
            isCurrent: () => !cancelled && navGenRef.current === baseline,
            onDowngrade: () => navigate('torr'),
          });
        } catch (error) {
          // Fail-closed: a gate/wiring/probe failure lands on the TorrServer
          // screen; logged as a code/name only (carry, task 13 review (6)).
          console.warn('[omp] startup gate failed:', errorTag(error));
          if (!cancelled && navGenRef.current === baseline) navigate('torr');
        }
      })();
    }, 1800);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [engine, ensureStorage, ensureWiring]);

  async function onTransferProfile(profileId: string): Promise<boolean> {
    try {
      const wired = await ensureWiring();
      const result = await wired.userData.resolveLocalTransfer(profileId, {
        deleteLegacyHistory: async () => {
          if (wired.storage.removeItemAsync === undefined) {
            throw new Error('removeItemAsync unavailable');
          }
          await wired.storage.removeItemAsync(HISTORY_STORAGE_KEY);
        },
      });
      return result.status === 'transferred';
    } catch (error) {
      console.warn('[omp] local transfer failed:', errorTag(error));
      return false;
    }
  }

  async function onCreateTransferProfile(): Promise<boolean> {
    try {
      const wired = await ensureWiring();
      await wired.userData.createTransferProfile();
      return true;
    } catch (error) {
      console.warn('[omp] transfer profile create failed:', errorTag(error));
      return false;
    }
  }

  async function onResolveTransferReconciliation(
    decision: Parameters<MobileUserDataServices['resolveTransferReconciliation']>[0],
  ): Promise<boolean> {
    try {
      const wired = await ensureWiring();
      const result = await wired.userData.resolveTransferReconciliation(decision);
      return result.status === 'resolved';
    } catch (error) {
      console.warn('[omp] transfer profile reconcile failed:', errorTag(error));
      return false;
    }
  }

  if (__DEV__ && playerSpike) return <PlayerSpikeScreen onClose={() => setPlayerSpike(false)} />;
  if (screen === 'splash') return <SplashScreen />;

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      {screen === 'torr' ? (
        <TorrServerScreen
          onConnected={() => navigate('home')}
          onRequireAuth={(sourceId, label) => {
            // CodeRabbit PR #85: target replacement supersedes any pending
            // auth attempt for the previous target.
            authGenRef.current += 1;
            setAuthTarget({ sourceId, label });
          }}
          onUserSelect={onUserSelect}
          ensureStorage={ensureStorage}
          ensureSecrets={ensureSecrets}
          discovery={wiring?.discovery}
          auth={wiring?.auth}
          bindings={wiring?.bindings}
          billing={wiring?.billing}
          currentSsid={currentSsid}
          localEngine={localEngine}
          selectionRef={selectionRef}
          onSignedIn={() => {
            setDeviceAccountConflict(false);
            void ensureWiring()
              .then((wired) => {
                wired.userData.start('account-login');
              })
              .catch((error) => {
                console.warn('[omp] userdata start failed:', errorTag(error));
              });
          }}
          onBeforeLogout={() =>
            ensureWiring()
              .then((wired) => wired.userData.handleLogout())
              .then(() => undefined)
              .catch((error) => {
                console.warn('[omp] userdata logout drain failed:', errorTag(error));
              })
          }
          deviceAccountConflict={deviceAccountConflict}
          onLogoutFailed={() => {
            // CodeRabbit PR #106: logout failed before clearing the session;
            // onBeforeLogout already stopped account userdata - restart it so
            // pending operations keep syncing under the retained session.
            void ensureWiring()
              .then((wired) => {
                recoverAfterFailedLogout(wired.auth, wired.userData);
              })
              .catch((error) => {
                console.warn('[omp] userdata restart failed:', errorTag(error));
              });
          }}
          onSignedOut={() => {
            setDeviceAccountConflict(false);
            // Greptile PR #106: after logout open local mode without auth.init(),
            // so a failed credential delete cannot restore the old session.
            void ensureWiring()
              .then((wired) => wired.userData.startLocal('app-start'))
              .catch((error) => {
                console.warn('[omp] userdata start failed:', errorTag(error));
              });
          }}
        />
      ) : (
        <HomeScreen
          initialTab={homeStartTab}
          onOpenTorrServer={() => navigate('torr')}
          onToggleDevTools={() => setDevToolsVisible((v) => !v)}
          detailDeps={{
            billing: wiring?.billing ?? null,
            ensureStorage,
            ensureSecrets,
            discovery: wiring?.discovery ?? null,
            // Greptile PR #92 P1 (r2): fallback seed only - an active engine
            // blocks the handoff when nothing was explicitly selected.
            localEngine,
            // Greptile PR #92 P1 (r2): the App-owned latest-selection ref -
            // the authoritative handoff target (engine-then-HTTP selection
            // hands off to the HTTP source).
            selection: selectionRef,
          }}
        />
      )}

      {authTarget !== null ? (
        <AuthModal
          serverLabel={authTarget.label}
          onSubmit={onAuthSubmit}
          onCancel={() => {
            // CodeRabbit PR #85: cancel supersedes the pending submit attempt.
            authGenRef.current += 1;
            setAuthTarget(null);
          }}
        />
      ) : null}

      {transferPrompt !== null ? (
        <LocalTransferModal
          prompt={transferPrompt}
          onTransfer={onTransferProfile}
          onCreateProfile={onCreateTransferProfile}
          onResolveReconciliation={onResolveTransferReconciliation}
          onDecline={() => {
            wiring?.userData.declineLocalTransfer();
          }}
        />
      ) : null}

      {__DEV__ && devToolsVisible ? (
        <View style={styles.devRow}>
          {/* All three device smokes stay reachable behind __DEV__ (CodeRabbit
              PR #79): lifecycle, fastresume-after-relaunch restore, and the
              sustained-load window. */}
          <Pressable
            onPress={() => {
              if (smokeRunning) return;
              setSmokeRunning(true);
              // Mobile UI audit FIX-6 + CodeRabbit PR #94 F-A: clear the
              // previous report when a run starts (a rejected run must never
              // keep a stale «smoke ok» visible) and record a visible failure
              // report on rejection (tag-only error, ADR-023 hygiene); the
              // finally cleanup keeps the dev buttons from staying disabled.
              setReport(null);
              void runLifecycleSmoke()
                .then((report) => setReport(report))
                .catch((error) =>
                  setReport({
                    kind: 'lifecycle',
                    ok: false,
                    steps: [],
                    events: [],
                    error: errorTag(error),
                  }),
                )
                .finally(() => setSmokeRunning(false));
            }}
            hitSlop={8}
          >
            <Text style={styles.devLink}>
              {smokeRunning ? 'smoke: running...' : 'smoke'}
            </Text>
          </Pressable>
          <Pressable onPress={() => setPlayerSpike(true)} hitSlop={8}>
            <Text style={styles.devLink}>player</Text>
          </Pressable>
          <Pressable
            onPress={() => {
              if (smokeRunning) return;
              setSmokeRunning(true);
              // CodeRabbit PR #94 F-A: same stale-report/failure rules.
              setReport(null);
              void runRestoreSmoke()
                .then((report) => setReport(report))
                .catch((error) =>
                  setReport({
                    kind: 'restore',
                    ok: false,
                    steps: [],
                    events: [],
                    error: errorTag(error),
                  }),
                )
                .finally(() => setSmokeRunning(false));
            }}
            hitSlop={8}
          >
            <Text style={styles.devLink}>restore</Text>
          </Pressable>
          <Pressable
            onPress={() => {
              if (smokeRunning) return;
              setSmokeRunning(true);
              // CodeRabbit PR #94 F-A: same stale-report/failure rules.
              setReport(null);
              void runSustainedSmoke()
                .then((report) => setReport(report))
                .catch((error) =>
                  setReport({
                    kind: 'sustained',
                    ok: false,
                    steps: [],
                    events: [],
                    error: errorTag(error),
                  }),
                )
                .finally(() => setSmokeRunning(false));
            }}
            hitSlop={8}
          >
            <Text style={styles.devLink}>sustained</Text>
          </Pressable>
          {report !== null ? (
            <Text style={styles.devStatus}>{report.ok ? 'smoke ok' : 'smoke FAIL'}</Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

const styles = {
  devRow: {
    position: 'absolute' as const,
    top: 48,
    right: 12,
    flexDirection: 'row' as const,
    gap: 8,
    alignItems: 'center' as const,
  },
  devLink: {
    color: colors.muted,
    fontSize: 10,
  },
  devStatus: {
    color: colors.muted,
    fontSize: 10,
  },
};