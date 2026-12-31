/**
 * TorrServer screen - Penpot board «TorrServer / Mobile» (400,0): single
 * screen (owner option A): search / manual input / account. Task 11: the
 * demo instance rows are replaced by the real source list - rows from
 * buildTorrServerRows (task 3) over MobileDiscovery (task 6) sources, with
 * statuses from probeAll(); Select/Remove/Refresh/Add-manual all go through
 * discovery (ADR-018: selection is explicit, nothing auto-connects). The
 * native mDNS permission denial (task 9 provider no-op) surfaces as a hint.
 * Owner 2026-12-25: TorrServer update check - the latest GitHub release
 * (YouROK/TorrServer) is compared with the connected instance version; when
 * it is newer, an update modal asks the owner to update (once per release,
 * dismissals persisted in AsyncStorage). Spec §7: the update modal stays
 * untouched. Task 12: the «Сервер OMP» section (baseUrl config + email
 * login, ADR-005) lives on this screen per owner ruling R2-Q5=b (no
 * Settings shell); the «не аутентифицирован» state stays visible until
 * verify succeeds (ADR-018: login is explicitly user-initiated).
 * Task 13: self_signed rows open the fingerprint confirmation (the «Доверять»
 * tap writes tlsFingerprint and retries through the trusted mobile
 * transport); auth_required rows hand sourceId+label to the App-level
 * AuthModal, whose submit stores credentials through the platform
 * SecretStore (secretRef only in persistence) and retries the connection.
 * Task 14: the «Привязка к сети» section binds the active source to the
 * current WiFi SSID (NetworkBindings, task 2) and lists SSID -> source with
 * unbind; the App-level SSID listener feeds the debounced auto-switch
 * (task 7 resolveNetworkSwitch) - this screen only renders the bindings.
 * Task 15: the special «Локальный движок» source entry (spec §5): a toggle
 * (enable/disable, explicit user action per ADR-018 §9) plus the row with
 * EngineManager health status (NOT an HTTP /echo), select -> the rust-local
 * playback path, and the ADR-018 §12 resource warning. The TorrServer
 * protocol is NOT emulated for it (spec Non-Goal).
 * Parsers+billing task §5.4 (three UI tweaks): the «Найти в сети» button
 * moved below the source list; the kind·status line moved into the row head
 * (right-aligned via the title's flex:1, STATUS_COLOR kept); per-source
 * «Изменить» ghost button opens an inline name/URL edit form
 * (discovery.renameSource -> store.renameSource).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { KeyboardAvoidingView, Linking, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { SecretStore } from '@omp/torrserver';
import { colors, fontSize, fontWeight, radius } from './tokens';
import { OmpButton, OmpInput } from './components';
import type { LocalEngineControl } from '../app/engine';
import { shouldRestartAccountUserData } from '../services/userData/logoutRecovery';
import {
  fetchLatestTorrServerRelease,
  isNewerRelease,
  loadSeenVersion,
  saveSeenVersion,
  type TorrServerRelease,
} from '../data/torrserver-update';
import { DEFAULT_LANGUAGE, createTranslator } from '../i18n/i18n';
import { ensureNsdPermission } from '../platform/nsd';
import type { StorageLike } from '../services/backendAuth';
import { AuthError, type BackendAuth } from '../services/backendAuth';
import { createBillingClient, type BillingClient } from '../services/billing';
import { errorTag } from '../services/errorTag';
import { RESULT_RENDER_CAP, visibleResults } from '../services/detailWatch';
import { writeHandoffSelection, type HandoffSelectionRef } from '../services/handoffSelection';
import type { NetworkBinding, NetworkBindings } from '../services/networkBindings';
import {
  defaultSortKey,
  isBlankQuery,
  searchParsers,
  sortResults,
  type SearchOutcome,
  type SortDir,
  type SortKey,
  type TorrentResult,
} from '../services/parsersSearch';
import { addMagnetToSource } from '../services/torrentHandoff';
import {
  probePeerFingerprint,
  trustFingerprintAndRetry,
} from '../services/torrserverTrustFlow';
import type { MobileDiscovery } from '../services/torrserverDiscovery';
import { buildTorrServerRows, type TorrServerRow } from '../services/torrserverListModel';

interface Props {
  onConnected: (sourceId: string) => void;
  onRequireAuth: (sourceId: string, label: string) => void;
  /**
   * CodeRabbit PR #85: explicit user-selection hook - called BEFORE
   * discovery.select so the App composition root can advance its
   * user-selection generation (a stale SSID resolver must not overwrite this
   * selection). Optional; the screen behaves identically without it.
   */
  onUserSelect?: () => void;
  /**
   * Task 13 wiring seams; the composition root (task 16) injects the wired
   * instances. Lazy + cached in App (AsyncStorage adapter / platform secure
   * store), so the flows never dead-end silently.
   */
  ensureStorage: () => Promise<StorageLike>;
  ensureSecrets: () => Promise<SecretStore>;
  /**
   * Task 6 discovery wiring; the composition root (task 16) injects it.
   * Until then the list renders empty and manual add stays inert.
   */
  discovery?: MobileDiscovery;
  /**
   * Task 12 backend-auth wiring; the composition root (task 16) injects it.
   * Until then the section renders and its actions stay inert.
   */
  auth?: BackendAuth;
  /**
   * Task 14 WiFi-binding wiring; the App composition root injects the same
   * NetworkBindings instance the auto-switch resolver uses. Until then the
   * binding section stays hidden.
   */
  bindings?: NetworkBindings;
  /**
   * Task 3 parsers-search wiring: the omp-billing client from the
   * composition root's Wiring bundle (same injection pattern as
   * discovery/auth/bindings). The client is stateless (open registry); until
   * the root passes the wired instance the screen lazily creates an
   * equivalent one, so the search section works either way.
   */
  billing?: BillingClient;
  /**
   * Task 14 current WiFi SSID from the App-level listener (platform/wifi.ts);
   * null means unavailable (permission denied / iOS / no native module) -
   * the section then shows the hint and the bind action stays hidden.
   */
  currentSsid?: string | null;
  /**
   * Task 15 local-engine wiring (spec §5): the composition root injects the
   * AppEngine-backed control (EngineManager health + explicit
   * enable/disable/select). Until then the special «Локальный движок» row
   * stays hidden (same pattern as discovery/auth/bindings).
   */
  localEngine?: LocalEngineControl;
  /**
   * Greptile PR #92 P1 (r2): the App-owned latest-selection ref shared with
   * the catalog detail handoff (services/handoffSelection.ts). The screen
   * writes its selections here (engine select / HTTP select / mount seed) and
   * reads the download target from it; App ownership lets the choice survive
   * screen switches instead of dying with this screen's state. CodeRabbit PR
   * #92 follow-up: every write goes through writeHandoffSelection, advancing
   * the sticky generation in-flight catalog handoffs compare against.
   */
  selectionRef: HandoffSelectionRef;
  /** Userdata lifecycle hooks (WP4): called after email-code sign-in. */
  onSignedIn?: () => void;
  /** Called before auth.logout() while the session token is still alive. */
  onBeforeLogout?: () => Promise<void>;
  /** Called after auth.logout() completed (session cleared). */
  onSignedOut?: () => void;
  /**
   * Called when auth.logout() failed while the session is still in memory
   * (the userdata runtime was already stopped by onBeforeLogout).
   */
  onLogoutFailed?: () => void;
  /**
   * CodeRabbit PR #106: a permanent device_account_conflict (this device ID
   * belongs to another account) pauses sync; the screen shows the notice
   * while the user stays signed in.
   */
  deviceAccountConflict?: boolean;
}

const t = createTranslator(DEFAULT_LANGUAGE);

// Task 12: typed error -> i18n key. AuthError codes come from the wire
// contract (task 5); plain Errors carry 'invalid_url' (setBaseUrl) and
// 'no_base_url' (request before the address is saved).
function authErrorKey(error: unknown): string {
  if (error instanceof AuthError) {
    switch (error.code) {
      case 'invalid_email':
        return 'omp.backend.error.invalid_email';
      case 'invalid_code':
        return 'omp.backend.error.invalid_code';
      case 'code_expired':
        return 'omp.backend.error.code_expired';
      case 'rate_limited':
        return 'omp.backend.error.rate_limited';
      case 'NETWORK_ERROR':
        return 'omp.backend.error.network';
      case 'BAD_RESPONSE':
        return 'omp.backend.error.bad_response';
      case 'HTTP':
        return 'omp.backend.error.http';
    }
  }
  if (error instanceof Error) {
    if (error.message === 'invalid_url') return 'omp.backend.error.invalid_url';
    if (error.message === 'no_base_url') return 'omp.backend.error.no_url';
  }
  return 'omp.backend.error.unknown';
}

// Status label color per model status key (task 3 keys); unknown keys fall
// back to muted.
const STATUS_COLOR: Record<string, string> = {
  'torrserver.status.ok': colors.ok,
  'torrserver.status.auth_required': colors.accent,
  'torrserver.status.self_signed': colors.accent,
  'torrserver.status.unreachable': colors.muted,
  'torrserver.status.probing': colors.muted,
};

// Task 15: the special row's status colors, keyed by the EngineManager
// health status (contract EngineHealthStatus: healthy/degraded/unavailable).
const LOCAL_HEALTH_COLOR: Record<string, string> = {
  healthy: colors.ok,
  degraded: colors.accent,
  unavailable: colors.muted,
};

// Demo instance version behind the «нужен ключ» row. The real instance
// version comes from TorrServer GET /version once the mDNS bridge (ADR-033)
// lands; the placeholder is older than the current GitHub release so the
// update modal is exercisable on device.
const DEMO_SERVER_VERSION = 'MatriX.151';

// Task 16 (spec §5): TorrServe APK handoff target - the official GitHub
// releases page (YouROK/TorrServe). "latest" keeps the link version-free;
// OMP never downloads the APK itself. The F-Droid package (ru.yourok.torrserve)
// is the alternative store the spec names; one official link is enough for
// the handoff button.
const TORRSERVER_HANDOFF_URL = 'https://github.com/youROK/TorrServe/releases/latest';

// Task 3 parsers-search (spec §4): client-side sort chips, rendered in this
// order; the default selection is date desc, falling back to seeds desc when
// every result is undated (defaultSortKey, spec §4 / CodeRabbit PR #91).
const SORT_KEYS: SortKey[] = ['seeds', 'peers', 'date', 'size'];

// Greptile PR #91 P1: a download interrupted by a 401 keeps its magnet here
// (module scope on purpose - the App unmounts this screen on successful
// sign-in via navigate('home'), so React state would drop the pending
// magnet). The mount effect resumes the handoff once the source is selected
// and holds stored credentials; a newer selection supersedes it.
interface PendingDownload {
  sourceId: string;
  magnet: string;
  resultId: string;
}
let pendingDownload: PendingDownload | null = null;

// Task 3 result meta line: parser/indexer badge + size + seeds/peers + date.
// Missing fields stay hidden; numbers/labels only (no localized template).
function resultMeta(result: TorrentResult): string {
  const parts: string[] = [
    result.indexer === null
      ? result.parserName
      : `${result.parserName} · ${result.indexer}`,
  ];
  if (result.sizeLabel !== null) parts.push(result.sizeLabel);
  // CodeRabbit PR #91: seeds and peers are shown independently - a result
  // with seeds but no peers still prints its seeds (42/-).
  if (result.seeds !== null || result.peers !== null) {
    parts.push(`${result.seeds ?? '-'}/${result.peers ?? '-'}`);
  }
  if (result.date !== null) parts.push(result.date);
  return parts.join(' · ');
}

export function TorrServerScreen({
  onConnected,
  onRequireAuth,
  onUserSelect,
  ensureStorage,
  ensureSecrets,
  discovery,
  auth,
  bindings,
  billing,
  currentSsid,
  localEngine,
  selectionRef,
  onSignedIn,
  onBeforeLogout,
  onSignedOut,
  onLogoutFailed,
  deviceAccountConflict = false,
}: Props) {
  const [rows, setRows] = useState<TorrServerRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [nsdDenied, setNsdDenied] = useState(false);
  // Mobile UI audit FIX-2: select re-entry guard (mirrors searchBusy/
  // localBusy) - a double tap on «Выбрать» must not run discovery.select
  // twice nor double-open onRequireAuth/openTrustPrompt.
  const [selectBusy, setSelectBusy] = useState(false);
  const [manualUrl, setManualUrl] = useState('');
  const [manualError, setManualError] = useState(false);
  const [update, setUpdate] = useState<TorrServerRelease | null>(null);
  // CodeRabbit PR #79: a failed release-page handoff must stay visible and
  // retryable instead of closing the prompt.
  const [updateError, setUpdateError] = useState(false);
  // Task 16 (spec §5): the TorrServe handoff open failure stays visible and
  // retryable (same PR #79 pattern as the update modal).
  const [handoffError, setHandoffError] = useState(false);

  // Task 13 self_signed flow (ADR-018: trust is written only on the explicit
  // «Доверять» tap). fingerprint is the probed peer-cert fingerprint shown for
  // confirmation; trustError keeps a failed retry visible and retryable.
  const [trustTarget, setTrustTarget] = useState<{
    sourceId: string;
    label: string;
    fingerprint: string;
  } | null>(null);
  const [trustBusy, setTrustBusy] = useState(false);
  const [trustError, setTrustError] = useState(false);
  // Task 16 carry (task 13 review (3)): a null fingerprint from the peer-cert
  // probe leaves nothing to confirm - the screen shows an explicit
  // "probe failed, retry" state instead of navigating Home silently. Cleared
  // on a successful list reload (loadAll) or a successful re-probe.
  const [probeFailed, setProbeFailed] = useState(false);

  // Parsers+billing §5.4: inline edit of one source (rename / base-URL
  // change), keyed by sourceId; opened from the row «Изменить» ghost button,
  // closed by Save (discovery.renameSource -> loadAll) or Cancel.
  const [editing, setEditing] = useState<{
    sourceId: string;
    instanceName: string;
    baseUrl: string;
  } | null>(null);
  const [editError, setEditError] = useState(false);
  // CodeRabbit PR #86: Save with an EMPTY required field used to return
  // silently (the form looked dead). This flag makes the omission visible;
  // cleared as soon as both fields are corrected (see the input handlers).
  const [editMissing, setEditMissing] = useState(false);

  // Task 3 parsers-search section (spec §4): inline search form over the
  // billing registry; results sort client-side; «Скачать» hands the magnet to
  // the selected TorrServer source. Inline-form pattern: the open button
  // reveals the form; searchOutcome null = not searched yet.
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchBusy, setSearchBusy] = useState(false);
  const [searchOutcome, setSearchOutcome] = useState<SearchOutcome | null>(null);
  // Greptile/CodeRabbit PR #91: getParsers() === null (registry offline /
  // error) is NOT an empty search - a distinct retryable error shows while
  // the previous results stay visible.
  const [searchError, setSearchError] = useState(false);
  // Mobile UI audit FIX-9: parser-search results are capped like the
  // WatchSheet list (RESULT_RENDER_CAP steps via «Показать ещё») - up to
  // 200 rows per parser × N parsers used to all mount at once. Reset on
  // every new result set (onSearch).
  const [resultsShown, setResultsShown] = useState(RESULT_RENDER_CAP);
  // CodeRabbit PR #91: the default sort is derived from the result set
  // (date desc; seeds desc when every result is undated - spec §4); an
  // explicit chip choice overrides the default and is kept while results
  // change.
  const [sortChoice, setSortChoice] = useState<{
    key: SortKey;
    dir: SortDir;
  } | null>(null);
  // Handoff feedback: busy id guards re-entrancy (one download at a time);
  // per-result inline outcome text (added/error/no_source).
  const [downloadBusyId, setDownloadBusyId] = useState<string | null>(null);
  const [downloadFeedback, setDownloadFeedback] = useState<{
    id: string;
    status: 'added' | 'failed' | 'no_source';
  } | null>(null);
  // CodeRabbit PR #91 Major / Greptile PR #91 P1 / Greptile PR #92 P1 (r2):
  // the most recent user selection is the handoff target ('local' = the rust
  // engine, string = HTTP sourceId, null = nothing selected yet). The ref is
  // App-owned (services/handoffSelection.ts) and shared with the catalog
  // detail handoff, so the choice survives screen switches.
  // discovery.getActive() alone is NOT enough: selecting the local engine
  // does not clear the saved HTTP source, and localEngine.isActive() alone
  // is not enough either (selecting an HTTP source does not clear the engine
  // state) - Greptile PR #92 P1 (r2): engine state over-blocks the latest
  // selection, so the ref, not the engine, is the target.
  // Greptile PR #91 P1: the mount effect resumes a retained 401 download at
  // most once per mount (see pendingDownload above).
  const resumeTriedRef = useRef(false);
  // Mobile UI audit FIX-13: the 401-resume effect below must NOT re-run when
  // the rows list reloads (loadAll lands right after mount, and the App
  // re-renders pass a fresh onRequireAuth identity) - that used to run the
  // effect cleanup mid-resume and discard the success feedback for a magnet
  // that already dispatched. Rows and the App-injected callback are read
  // lazily through refs instead; the effect deps stay wiring-only, so
  // cancellation happens on unmount / wiring change (selection changes are
  // checked against selectionRef before dispatch).
  const rowsRef = useRef<TorrServerRow[]>([]);
  rowsRef.current = rows;
  const onRequireAuthRef = useRef(onRequireAuth);
  onRequireAuthRef.current = onRequireAuth;
  // Mobile UI audit FIX-3: synchronous busy guards for the two store-
  // mutating handlers (same ref pattern as loadInFlight above); a double
  // tap must not double-add a manual source nor double-rename.
  const addBusyRef = useRef(false);
  const saveEditBusyRef = useRef(false);
  // CodeRabbit PR #94 follow-up (F-2): monotonic run tokens for the two
  // busy guards - a handler releases its guard ONLY while its own token is
  // still the active one, so a run whose queued loadAll is pending can never
  // clear the guard a LATER run already claimed (token mismatch = someone
  // else owns the guard now).
  const addRunRef = useRef(0);
  const saveEditRunRef = useRef(0);

  // CodeRabbit PR #91: derived default sort (date desc; seeds desc when every
  // result is undated - spec §4) unless an explicit chip choice exists.
  const effectiveSortKey: SortKey =
    sortChoice?.key ??
    (searchOutcome !== null ? defaultSortKey(searchOutcome.results) : 'date');
  const effectiveSortDir: SortDir = sortChoice?.dir ?? 'desc';
  // FIX-9: sorted results computed once; the cap slice (visibleResults)
  // applies at render time, keeping sort chips and row rendering intact.
  const sortedResults =
    searchOutcome === null
      ? []
      : sortResults(searchOutcome.results, effectiveSortKey, effectiveSortDir);

  // Registry client: the injected Wiring instance when the composition root
  // passes one (same pattern as discovery/auth/bindings); the client is
  // stateless, so the screen lazily creates an equivalent one until then.
  const ownBillingRef = useRef<BillingClient | null>(null);
  function getBillingClient(): BillingClient {
    if (billing !== undefined) return billing;
    if (ownBillingRef.current === null) {
      ownBillingRef.current = createBillingClient();
    }
    return ownBillingRef.current;
  }

  // Task 12 «Сервер OMP» section state (ADR-018: nothing automatic - the
  // session is only loaded on mount via init() and the login flow is
  // explicitly user-initiated).
  const [ompUrl, setOmpUrl] = useState('');
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [authed, setAuthed] = useState(false);
  const [authBusy, setAuthBusy] = useState(false);
  const [logoutBusy, setLogoutBusy] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const logoutBusyRef = useRef(false);

  // Task 14 «Привязка к сети»: persisted SSID -> source bindings (task 2);
  // the list reloads after every bind/unbind so the section mirrors storage.
  const [bindingList, setBindingList] = useState<NetworkBinding[]>([]);

  // Task 15 «Локальный движок» (spec §5): EngineManager health status for
  // the rust-local engine ('healthy' | 'degraded' | 'unavailable'; a failed
  // probe reads as 'unavailable' - worst case, same rule as select()), plus
  // the busy/error flags for the explicit toggle/select actions (ADR-018:
  // the engine is never started automatically).
  const [localHealth, setLocalHealth] = useState<
    'healthy' | 'degraded' | 'unavailable' | null
  >(null);
  const [localBusy, setLocalBusy] = useState(false);
  const [localError, setLocalError] = useState(false);

  const refreshLocalHealth = useCallback(async () => {
    if (localEngine === undefined) return;
    try {
      const health = await localEngine.health();
      setLocalHealth(health.status);
    } catch {
      setLocalHealth('unavailable');
    }
  }, [localEngine]);

  // Mount/wiring: show the current EngineManager health (cached probe).
  useEffect(() => {
    void refreshLocalHealth();
  }, [refreshLocalHealth]);

  // Toggle ON/OFF (explicit user action, ADR-018 §9): enable = initialize +
  // start, disable = stop; the health cache is refreshed by the control, so
  // the status line re-probes after every switch.
  function onToggleLocalEngine() {
    if (localEngine === undefined || localBusy || localHealth === null) return;
    const on = localHealth === 'healthy' || localHealth === 'degraded';
    setLocalBusy(true);
    setLocalError(false);
    void (async () => {
      try {
        if (on) {
          await localEngine.disable();
        } else {
          await localEngine.enable();
        }
      } catch {
        setLocalError(true);
      } finally {
        await refreshLocalHealth();
        setLocalBusy(false);
      }
    })();
  }

  // Select: EngineManager.select() (fresh probe under the local-only
  // policy) -> the rust-local playback path (onConnected); a rejected
  // selection (engine not healthy) surfaces the error instead of navigating.
  function onSelectLocalEngine() {
    if (localEngine === undefined || localBusy) return;
    setLocalBusy(true);
    setLocalError(false);
    void (async () => {
      try {
        // CodeRabbit PR #85 pattern (Greptile PR #92 P1): advance the
        // user-selection generation BEFORE the select lands, so a pending
        // SSID auto-switch resolver run is superseded and cannot overwrite
        // the engine choice with its bound source at the final write.
        onUserSelect?.();
        await localEngine.select();
        // CodeRabbit PR #91 Major: the local engine becomes the tracked
        // handoff target - downloads then show the choose-server hint
        // (spec §4) instead of hitting a stale saved HTTP source. Written via
        // writeHandoffSelection (CodeRabbit PR #92 follow-up) so the sticky
        // generation advances for any in-flight catalog handoff.
        writeHandoffSelection(selectionRef, 'local');
        onConnected('rust-local');
      } catch {
        setLocalError(true);
      } finally {
        setLocalBusy(false);
      }
    })();
  }

  // Mount: seed the baseUrl field from storage and load any persisted
  // session into memory (init() is fail-safe); the section then reflects
  // getSession() presence (authenticated vs «не аутентифицирован»).
  useEffect(() => {
    if (auth === undefined) return;
    setOmpUrl(auth.getBaseUrl() ?? '');
    let cancelled = false;
    void (async () => {
      try {
        await auth.init();
      } catch {
        // fail-safe: stay unauthenticated if the store errors
      }
      if (!cancelled) setAuthed(auth.getSession() !== null);
    })();
    return () => {
      cancelled = true;
    };
  }, [auth]);

  function onSaveOmpUrl() {
    if (auth === undefined) return;
    const url = ompUrl.trim();
    if (url === '') return;
    void (async () => {
      try {
        await auth.setBaseUrl(url);
        // Show the normalized URL the service persisted.
        setOmpUrl(auth.getBaseUrl() ?? url);
        setAuthError(null);
      } catch (error) {
        setAuthError(authErrorKey(error));
      }
    })();
  }

  function onSendCode() {
    if (auth === undefined || authBusy) return;
    const mail = email.trim();
    if (mail === '') return;
    setAuthBusy(true);
    setAuthError(null);
    void (async () => {
      try {
        await auth.requestEmailCode(mail);
      } catch (error) {
        setAuthError(authErrorKey(error));
      } finally {
        setAuthBusy(false);
      }
    })();
  }

  function onVerifyCode() {
    if (auth === undefined || authBusy) return;
    const mail = email.trim();
    const verifyCode = code.trim();
    if (mail === '' || verifyCode === '') return;
    setAuthBusy(true);
    setAuthError(null);
    void (async () => {
      try {
        await auth.verifyEmailCode(mail, verifyCode);
        setCode('');
        setAuthed(true);
        onSignedIn?.();
      } catch (error) {
        setAuthError(authErrorKey(error));
      } finally {
        setAuthBusy(false);
      }
    })();
  }

  function onLogout() {
    if (auth === undefined || logoutBusyRef.current) return;
    logoutBusyRef.current = true;
    setLogoutBusy(true);
    void (async () => {
      // Userdata drain runs BEFORE auth.logout() while the token is alive.
      try {
        await onBeforeLogout?.();
      } catch {
        // fail-safe: logout continues even if the drain throws
      }
      try {
        await auth.logout();
      } catch (error) {
        // CodeRabbit PR #106: a failed credential delete must not show the
        // logged-out state or start local userdata over a retained session.
        setAuthError(authErrorKey(error));
        // CodeRabbit PR #106: onBeforeLogout already stopped the userdata
        // runtime. If the session is still in memory (the reset-marker write
        // failed before any state change), restart account userdata.
        if (shouldRestartAccountUserData(auth.getSession())) onLogoutFailed?.();
        return;
      }
      setAuthed(false);
      setCode('');
      setAuthError(null);
      onSignedOut?.();
    })().finally(() => {
      logoutBusyRef.current = false;
      setLogoutBusy(false);
    });
  }

  // Refresh = restart providers (backend endpoint re-fetched) + re-probe
  // every stored source; statuses feed the task 3 row model.
  // Task 16 carry (task 11 review (1)): a re-entrant call (double tap on
  // «Найти в сети», or a trigger landing while a cycle is in flight) must not
  // start an overlapping refresh - probeAll would re-probe every source twice
  // and the slower cycle could clobber the newer rows.
  // CodeRabbit PR #85: keep the overlap guard, but a trigger landing mid-cycle
  // (e.g. a source add/remove invalidating the in-flight snapshot) queues
  // exactly ONE follow-up refresh instead of being dropped - the completed
  // action must update the display without another user action.
  const loadInFlight = useRef(false);
  const refreshQueued = useRef(false);
  const loadAll = useCallback(async () => {
    if (discovery === undefined) return;
    if (loadInFlight.current) {
      refreshQueued.current = true;
      return;
    }
    loadInFlight.current = true;
    try {
      do {
        refreshQueued.current = false;
        setLoading(true);
        setLoadError(false);
        try {
          const sources = await discovery.refresh();
          const active = await discovery.getActive();
          const statuses = await discovery.probeAll();
          setRows(buildTorrServerRows(sources, active?.sourceId ?? null, statuses));
          setProbeFailed(false);
        } catch {
          setLoadError(true);
        } finally {
          setLoading(false);
        }
      } while (refreshQueued.current);
    } finally {
      loadInFlight.current = false;
    }
  }, [discovery]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      if (discovery !== undefined) {
        // Task 9: denial makes the mDNS provider a no-op - surface the hint
        // (Android only; iOS has no native module in this slice). Task 11
        // carry: a throwing permission gate must not skip the data load.
        try {
          const granted = await ensureNsdPermission();
          if (!cancelled && Platform.OS === 'android' && !granted) {
            setNsdDenied(true);
          }
        } catch {
          if (!cancelled && Platform.OS === 'android') {
            setNsdDenied(true);
          }
        }
      }
      await loadAll();
    })();
    return () => {
      cancelled = true;
      // CodeRabbit PR #85 EfXy/EX3-: discard queued refreshes on unmount so
      // a remounted screen does not restart network browsing for a screen
      // that is gone.
      refreshQueued.current = false;
    };
  }, [discovery, loadAll]);

  // Task 14: load the persisted SSID -> source bindings whenever the wiring
  // lands; createNetworkBindings is fail-safe, the catch keeps the section
  // empty instead of unhandled.
  useEffect(() => {
    if (bindings === undefined) return;
    let cancelled = false;
    void bindings
      .list()
      .then((list) => {
        if (!cancelled) setBindingList(list);
      })
      .catch(() => {
        if (!cancelled) setBindingList([]);
      });
    return () => {
      cancelled = true;
    };
  }, [bindings]);

  // CodeRabbit PR #91 Major / Greptile PR #91 P1: seed the tracked handoff
  // target from persisted state (fail-closed: an active engine selection wins
  // - a stale saved HTTP source must never receive the magnet after the
  // engine was chosen), then resume a download retained across a 401
  // sign-in (module-level pendingDownload) once its source is the selected
  // target. The resume runs at most once per mount; a newer selection
  // supersedes the retained download.
  useEffect(() => {
    if (resumeTriedRef.current) return;
    let cancelled = false;
    void (async () => {
      if (selectionRef.current === null) {
        if (localEngine !== undefined && localEngine.isActive()) {
          // Seed writes go through writeHandoffSelection (CodeRabbit PR #92
          // follow-up) so the sticky generation advances like any other write.
          writeHandoffSelection(selectionRef, 'local');
        } else if (discovery !== undefined) {
          try {
            const active = await discovery.getActive();
            if (!cancelled && active !== undefined) {
              writeHandoffSelection(selectionRef, active.sourceId);
            }
          } catch {
            // Seed stays null: download shows the choose-server hint.
          }
        }
      }
      if (cancelled) return;
      const pending = pendingDownload;
      if (pending === null) return;
      resumeTriedRef.current = true;
      pendingDownload = null;
      if (selectionRef.current !== pending.sourceId) return;
      // CodeRabbit PR #94 F-D: capture the selection generation at resume
      // start - the auth_failed branch opens the credentials modal ONLY while
      // the selection is unchanged (a newer selection supersedes the retained
      // download; a stale resume result must never retarget the modal).
      const generation = selectionRef.generation;
      try {
        const [storage, secrets] = await Promise.all([
          ensureStorage(),
          ensureSecrets(),
        ]);
        const { createTrustFlowPlatform } =
          await import('../platform/trustFlowPlatform');
        const outcome = await addMagnetToSource(
          { storage, secrets, platform: createTrustFlowPlatform(secrets) },
          pending.sourceId,
          pending.magnet,
        );
        if (cancelled) return;
        if (outcome.status === 'added') {
          setDownloadFeedback({ id: pending.resultId, status: 'added' });
        } else if (outcome.status === 'auth_failed') {
          // Credentials still rejected: reopen the credentials modal - but
          // only while the selection is unchanged (CodeRabbit PR #94 F-D: a
          // selection made during the resume supersedes the retained download,
          // so the stale modal must never open for the old sourceId).
          // FIX-13: rows read via the ref (lazy) - a list reload during the
          // resume must not cancel this run.
          if (selectionRef.generation === generation) {
            onRequireAuthRef.current(
              pending.sourceId,
              rowsRef.current.find((row) => row.sourceId === pending.sourceId)?.title ??
                pending.sourceId,
            );
          }
        } else {
          setDownloadFeedback({
            id: pending.resultId,
            status: outcome.status === 'no_source' ? 'no_source' : 'failed',
          });
        }
      } catch (error) {
        console.warn('[omp] download resume failed:', errorTag(error));
        if (!cancelled) {
          setDownloadFeedback({ id: pending.resultId, status: 'failed' });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // FIX-13: deps stay wiring-only - rows/onRequireAuth are read via refs
    // (see rowsRef above), so a rows reload or an App re-render cannot
    // cancel an in-flight resume; only unmount / wiring change invalidates.
  }, [discovery, localEngine, ensureStorage, ensureSecrets]);

  // Task 14: bind the ACTIVE source to the current SSID («Привязать к
  // текущей сети»); hidden without an SSID or an active row (ADR-018: the
  // tap is the only binding-writing action).
  function onBindCurrentNetwork() {
    if (bindings === undefined || discovery === undefined) return;
    if (currentSsid === null || currentSsid === undefined) return;
    // CodeRabbit PR #85: bind the CURRENT discovery selection, not the
    // rendered rows' cached active row - a selection landing after the last
    // load (e.g. an auth-required source whose modal was cancelled) would
    // otherwise bind the stale active source.
    void discovery
      .getActive()
      .then((active) => {
        if (active === undefined) return undefined;
        return bindings
          .bind(currentSsid, active.sourceId)
          .then(() => bindings.list())
          .then((list) => setBindingList(list));
      })
      .catch(() => undefined);
  }

  function onUnbind(ssid: string) {
    if (bindings === undefined) return;
    void bindings
      .unbind(ssid)
      .then(() => bindings.list())
      .then((list) => setBindingList(list))
      .catch(() => undefined);
  }

  // Binding row label: SSID -> source title (rows model), falling back to
  // the raw sourceId when the source was removed since the binding landed.
  function bindingLabel(binding: NetworkBinding): string {
    const title = rows.find((row) => row.sourceId === binding.sourceId)?.title;
    return `${binding.ssid} -> ${title ?? binding.sourceId}`;
  }

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const seen = await loadSeenVersion();
      const latest = await fetchLatestTorrServerRelease();
      if (cancelled || latest === null) {
        return;
      }
      const base = seen ?? DEMO_SERVER_VERSION;
      if (isNewerRelease(latest.tag, base)) {
        setUpdate(latest);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  function dismissUpdate() {
    setUpdateError(false);
    if (update !== null) {
      // CodeRabbit PR #79: a rejected save must not interrupt navigation.
      void saveSeenVersion(update.tag).catch(() => undefined);
    }
    setUpdate(null);
  }

  // ADR-018: selection is explicit (a tap on Select). auth_required rows open
  // the auth modal (task 13: credentials go through the platform SecretStore),
  // self_signed rows open the fingerprint confirmation (task 13: «Доверять»
  // writes tlsFingerprint and retries through the trusted transport); other
  // rows go Home.
  function onSelect(row: TorrServerRow) {
    if (discovery === undefined || selectBusy) return;
    setSelectBusy(true);
    void (async () => {
      try {
        // CodeRabbit PR #85: advance the user-selection generation BEFORE the
        // select lands, so an in-flight SSID resolver run is superseded.
        onUserSelect?.();
        await discovery.select(row.sourceId);
        // CodeRabbit PR #91 Major: this HTTP source is now the tracked
        // handoff target (supersedes a previous local-engine selection).
        // Written via writeHandoffSelection (CodeRabbit PR #92 follow-up) so
        // the sticky generation advances for any in-flight catalog handoff.
        writeHandoffSelection(selectionRef, row.sourceId);
      } catch {
        // Unknown source (removed since render): resync the list.
        await loadAll();
        return;
      }
      if (row.statusKey === 'torrserver.status.auth_required') {
        onRequireAuth(row.sourceId, row.title);
      } else if (row.statusKey === 'torrserver.status.self_signed') {
        await openTrustPrompt(row);
      } else {
        onConnected(row.sourceId);
      }
    })().finally(() => setSelectBusy(false));
  }

  // Task 13: probe the peer certificate and show it for confirmation. A null
  // fingerprint (probe failure / plaintext) leaves nothing to confirm - task
  // 16 carry (task 13 review (3)): the row shows an explicit "probe failed,
  // retry" state instead of navigating Home silently (ADR-018: no silent
  // pass-through of an unconfirmed certificate).
  async function openTrustPrompt(row: TorrServerRow) {
    if (discovery === undefined) return;
    try {
      const source = await discovery.store.get(row.sourceId);
      if (source === undefined) {
        await loadAll();
        return;
      }
      const secrets = await ensureSecrets();
      const { createTrustFlowPlatform } = await import('../platform/trustFlowPlatform');
      const fingerprint = await probePeerFingerprint(
        createTrustFlowPlatform(secrets),
        source.baseUrl,
      );
      if (fingerprint === null) {
        setProbeFailed(true);
        return;
      }
      setProbeFailed(false);
      setTrustTarget({ sourceId: row.sourceId, label: row.title, fingerprint });
    } catch {
      await loadAll();
    }
  }

  // «Доверять»: write the confirmed fingerprint onto the source record and
  // retry through the mobile transport (trusted fingerprint + Authorization
  // when credentials are stored). This explicit tap is the only place trust
  // is persisted (ADR-018).
  function onTrust() {
    if (trustTarget === null || trustBusy) return;
    const target = trustTarget;
    setTrustBusy(true);
    setTrustError(false);
    void (async () => {
      try {
        const [storage, secrets] = await Promise.all([
          ensureStorage(),
          ensureSecrets(),
        ]);
        const { createTrustFlowPlatform } = await import('../platform/trustFlowPlatform');
        const outcome = await trustFingerprintAndRetry(
          { storage, secrets, platform: createTrustFlowPlatform(secrets) },
          target.sourceId,
          target.fingerprint,
        );
        if (outcome.status === 'connected') {
          setTrustTarget(null);
          onConnected(target.sourceId);
        } else if (outcome.status === 'auth_failed') {
          // Greptile PR #85 F8: 401 -> open the credentials modal instead of
          // a dead-end error banner. The fingerprint is already persisted by
          // trustFingerprintAndRetry, so the modal's retry reuses it.
          setTrustTarget(null);
          onRequireAuth(target.sourceId, target.label);
        } else {
          setTrustError(true);
        }
      } catch (error) {
        // Task 16 carry (task 13 review (6)): swallowed flow errors get a
        // console.warn with the error code/name ONLY - never the message
        // (request data / credentials-adjacent context, ADR-023 hygiene).
        console.warn('[omp] trust retry failed:', errorTag(error));
        setTrustError(true);
      } finally {
        setTrustBusy(false);
      }
    })();
  }

  function dismissTrust() {
    setTrustTarget(null);
    setTrustError(false);
  }

  function onRemove(sourceId: string) {
    if (discovery === undefined) return;
    void discovery
      .remove(sourceId)
      .then(() => loadAll())
      .catch(() => setLoadError(true));
  }

  // Parsers+billing §5.4: open the inline edit form seeded from the STORED
  // record (the rendered subtitle carries a version suffix, so it cannot seed
  // the URL field). A source removed meanwhile resyncs the list.
  function onEditSource(row: TorrServerRow) {
    if (discovery === undefined) return;
    void (async () => {
      try {
        const source = await discovery.store.get(row.sourceId);
        if (source === undefined) {
          await loadAll();
          return;
        }
        setEditError(false);
        setEditMissing(false);
        setEditing({
          sourceId: source.sourceId,
          instanceName: source.instanceName,
          baseUrl: source.baseUrl,
        });
      } catch {
        await loadAll();
      }
    })();
  }

  // §5.4: Save -> discovery.renameSource (the store validates/normalizes the
  // URL and rejects unknown ids) -> list reload; a rejected edit keeps the
  // form open with the error text (same pattern as manual add).
  function onSaveEdit() {
    if (discovery === undefined || editing === null || saveEditBusyRef.current) return;
    const target = editing;
    const instanceName = target.instanceName.trim();
    const baseUrl = target.baseUrl.trim();
    if (instanceName === '' || baseUrl === '') {
      // Visible feedback instead of a silent no-op (CodeRabbit PR #86);
      // the message clears when both fields are corrected.
      setEditMissing(true);
      return;
    }
    saveEditBusyRef.current = true;
    // CodeRabbit PR #94 follow-up (F-2): token-scoped release - the success
    // path and the finally clear the guard ONLY while this run still owns it;
    // a second edit claiming the guard during this run's queued loadAll keeps
    // its own guard (token mismatch), so a third submit stays blocked.
    const token = ++saveEditRunRef.current;
    const releaseGuard = () => {
      if (saveEditRunRef.current === token) saveEditBusyRef.current = false;
    };
    void (async () => {
      try {
        await discovery.renameSource(target.sourceId, { instanceName, baseUrl });
        // CodeRabbit PR #94 F-E: release the busy guard as soon as the store
        // mutation SUCCEEDS (the form is already closed below) - the queued
        // loadAll refresh must not hold the guard, or a second distinct edit
        // during the refresh would return silently. finally stays as the
        // failure-safe release (error path keeps the guard until the error
        // state is set, so the open form still shows it).
        releaseGuard();
        setEditing(null);
        setEditError(false);
        setEditMissing(false);
        await loadAll();
      } catch {
        setEditError(true);
      } finally {
        releaseGuard();
      }
    })();
  }

  function onCancelEdit() {
    setEditing(null);
    setEditError(false);
    setEditMissing(false);
  }

  // CodeRabbit PR #86: the edit-form validation feedback is tied to the
  // inputs themselves - accessibilityLabel carries the error text (native
  // screen readers do not consume accessibilityState.invalid reliably),
  // while the visible Text below keeps sighted users informed.
  const editProblemLabel = editError
    ? t('torrserver.edit.invalid')
    : editMissing
      ? t('torrserver.edit.required')
      : undefined;

  // Task 3: registry-driven search. getParsers() is fail-safe (null on any
  // failure -> registry-unavailable error state, NOT an empty search:
  // Greptile/CodeRabbit PR #91); searchParsers settles per parser (partial
  // failures surface via failedParsers; enabled + valid-URL filtering is
  // internal to the service). The isBlankQuery guard keeps a blank/whitespace
  // query from ever firing.
  function onSearch() {
    if (searchBusy) return;
    const query = searchQuery.trim();
    if (isBlankQuery(query)) return;
    setSearchBusy(true);
    setSearchError(false);
    void (async () => {
      try {
        const parsers = await getBillingClient().getParsers();
        if (parsers === null) {
          // Registry offline/error: keep the previous results visible and
          // show a retryable error instead of "nothing found".
          setSearchError(true);
          return;
        }
        setSearchOutcome(await searchParsers({ query, parsers }));
        // FIX-9: a new result set restarts the rendered-row cap.
        setResultsShown(RESULT_RENDER_CAP);
      } catch {
        // Defensive net: both callees are contractually fail-safe (never
        // throw); a broken contract reads as the same registry error and
        // keeps the previous results.
        setSearchError(true);
      } finally {
        setSearchBusy(false);
      }
    })();
  }

  // Sort chips: re-pressing the active chip flips direction; another chip
  // activates with the default desc direction (spec §4). The choice is kept
  // while results change (the derived default only applies without one).
  function onSortChip(key: SortKey) {
    if (key === effectiveSortKey) {
      setSortChoice({ key, dir: effectiveSortDir === 'asc' ? 'desc' : 'asc' });
    } else {
      setSortChoice({ key, dir: 'desc' });
    }
  }

  // «Скачать»: hand the magnet to the TRACKED selection target (CodeRabbit
  // PR #91 Major / Greptile PR #91 P1: NOT discovery.getActive() - selecting
  // the local engine does not clear the saved HTTP source, and the magnet must
  // not reach a stale server; spec §4: engine selected / nothing selected ->
  // «Выберите сервер TorrServer» hint). Outcomes: added -> inline success;
  // auth_failed -> preserve the pending magnet and open the existing
  // AuthModal pattern (onRequireAuth) - Greptile PR #91 P1: a successful
  // sign-in resumes the handoff via the module-level pendingDownload (the App
  // unmounts this screen on navigate('home')); CodeRabbit PR #91 Major: a late
  // 401 must not replace another source's auth flow - the modal opens only
  // while this source is still the selected target; no_source/failed ->
  // inline text.
  function onDownload(result: TorrentResult) {
    if (!result.canDownload || result.magnet === null) return;
    if (downloadBusyId !== null) return;
    const target = selectionRef.current;
    if (target === null || target === 'local') {
      // Nothing selected or the local engine is selected: spec §4 hint.
      setDownloadFeedback({ id: result.id, status: 'no_source' });
      return;
    }
    const disc = discovery;
    if (disc === undefined) {
      setDownloadFeedback({ id: result.id, status: 'no_source' });
      return;
    }
    const magnet = result.magnet;
    const id = result.id;
    const sourceId = target;
    setDownloadBusyId(id);
    setDownloadFeedback(null);
    void (async () => {
      try {
        const [storage, secrets] = await Promise.all([
          ensureStorage(),
          ensureSecrets(),
        ]);
        const { createTrustFlowPlatform } = await import('../platform/trustFlowPlatform');
        const outcome = await addMagnetToSource(
          { storage, secrets, platform: createTrustFlowPlatform(secrets) },
          sourceId,
          magnet,
        );
        if (outcome.status === 'added') {
          setDownloadFeedback({ id, status: 'added' });
        } else if (outcome.status === 'auth_failed') {
          // CodeRabbit PR #91 Major: a late auth failure must not replace an
          // ongoing auth flow for another source - open the modal only while
          // this source is still the selected target.
          if (selectionRef.current !== sourceId) {
            setDownloadFeedback({ id, status: 'failed' });
            return;
          }
          // Greptile PR #91 P1: preserve the pending magnet so a successful
          // sign-in resumes the handoff (the App unmounts this screen on
          // navigate('home')).
          pendingDownload = { sourceId, magnet, resultId: id };
          setDownloadFeedback(null);
          onRequireAuth(
            sourceId,
            rows.find((row) => row.sourceId === sourceId)?.title ?? sourceId,
          );
        } else if (outcome.status === 'no_source') {
          // The source is gone from the store: nothing to resume later.
          pendingDownload = null;
          setDownloadFeedback({ id, status: 'no_source' });
        } else {
          setDownloadFeedback({ id, status: 'failed' });
        }
      } catch (error) {
        // Trust-input construction errors: tag-only log (ADR-023 hygiene),
        // inline error text (same pattern as onTrust).
        console.warn('[omp] download handoff failed:', errorTag(error));
        setDownloadFeedback({ id, status: 'failed' });
      } finally {
        setDownloadBusyId(null);
      }
    })();
  }

  // Task 16 (spec §5): TorrServe APK handoff - open the official releases
  // page via Linking (no hardcoded version; OMP never downloads the APK).
  // A failed open stays visible and retryable (CodeRabbit PR #79 pattern,
  // same as the update modal); the error is logged as a code/name only.
  function onHandoff() {
    setHandoffError(false);
    void (async () => {
      try {
        await Linking.openURL(TORRSERVER_HANDOFF_URL);
      } catch (error) {
        console.warn('[omp] TorrServe handoff failed:', errorTag(error));
        setHandoffError(true);
      }
    })();
  }

  function onAddManual() {
    if (discovery === undefined || addBusyRef.current) return;
    const baseUrl = manualUrl.trim();
    if (baseUrl === '') return;
    addBusyRef.current = true;
    // CodeRabbit PR #94 follow-up (F-2): token-scoped release - the success
    // path and the finally clear the guard ONLY while this run still owns it;
    // an add claiming the guard during this run's queued loadAll keeps its
    // own guard (token mismatch), so a third submit stays blocked.
    const token = ++addRunRef.current;
    const releaseGuard = () => {
      if (addRunRef.current === token) addBusyRef.current = false;
    };
    void (async () => {
      try {
        await discovery.addManual({ baseUrl });
        // CodeRabbit PR #94 F-E: release the busy guard as soon as the store
        // mutation SUCCEEDS (the URL field is cleared below) - the queued
        // loadAll refresh must not hold the guard, or adding another distinct
        // URL during the refresh would return silently. finally stays as the
        // failure-safe release (error path keeps the guard until the error
        // state is set, so the form still shows it).
        releaseGuard();
        setManualUrl('');
        setManualError(false);
        await loadAll();
      } catch {
        // store.addManual rejects invalid URLs (parseBaseUrl).
        setManualError(true);
      } finally {
        releaseGuard();
      }
    })();
  }

  return (
    // Greptile PR #85 F5: scrollable content - the manual-add form and source
    // rows no longer push the save button off-screen on small devices; the
    // update/trust modals below stay absolute-fill overlays OUTSIDE the
    // ScrollView (inside the container), so they still cover the full screen.
    <KeyboardAvoidingView
      style={styles.container}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      {/* Mobile UI audit FIX-10: taps on controls behind the soft keyboard
          reach their handlers instead of only dismissing the keyboard. */}
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        keyboardShouldPersistTaps="handled"
      >
      <Text style={styles.title}>TorrServer</Text>

      {loading ? <Text style={styles.hint}>{t('torrserver.loading')}</Text> : null}
      {loadError ? <Text style={styles.errorText}>{t('torrserver.error')}</Text> : null}
      {nsdDenied ? <Text style={styles.errorText}>{t('torrserver.mdns.denied')}</Text> : null}
      {probeFailed ? (
        // Task 16 carry (task 13 review (3)): explicit retry state for a
        // failed peer-cert probe; retry re-runs the list refresh (statuses
        // re-probe and the flag clears on success).
        <View style={styles.probeFailedRow}>
          <Text style={styles.errorText}>{t('torrserver.trust.probe_failed')}</Text>
          <OmpButton
            label={t('torrserver.trust.retry')}
            variant="ghost"
            onPress={() => void loadAll()}
            padHorizontal={8}
          />
        </View>
      ) : null}

      {!loading && !loadError && rows.length === 0 ? (
        <Text style={styles.hint}>{t('torrserver.empty')}</Text>
      ) : null}

      {localEngine !== undefined ? (
        // Task 15 special source entry (spec §5, rank `local`): status from
        // EngineManager health, explicit toggle + select, ADR-018 §12
        // resource warning. Rendered above the discovery rows (built-in
        // engine = production-v1 preferred engine).
        <View style={styles.sourceRow}>
          <View style={styles.sourceHead}>
            <View
              style={[
                styles.dot,
                localHealth === 'healthy'
                  ? { backgroundColor: colors.ok }
                  : styles.dotOutline,
              ]}
            />
            <Text style={styles.rowTitle} numberOfLines={1}>
              {t('torrserver.local.title')}
            </Text>
            {localEngine.isActive() ? (
              <Text style={[styles.rowStatus, { color: colors.ok }]}>
                {t('torrserver.row.active')}
              </Text>
            ) : null}
          </View>
          <Text style={styles.rowSubtitle} numberOfLines={1}>
            {t('torrserver.local.subtitle')}
          </Text>
          <Text
            style={[
              styles.rowStatus,
              { color: LOCAL_HEALTH_COLOR[localHealth ?? 'unavailable'] ?? colors.muted },
            ]}
          >
            {t(`torrserver.local.status.${localHealth ?? 'unavailable'}`)}
          </Text>
          <Text style={styles.warning}>{t('torrserver.local.resource')}</Text>
          <View style={styles.rowActions}>
            <View style={styles.rowAction}>
              <OmpButton
                label={t('torrserver.select')}
                onPress={onSelectLocalEngine}
                padHorizontal={8}
              />
            </View>
            <View style={styles.rowAction}>
              <OmpButton
                label={
                  localBusy
                    ? t('torrserver.local.pending')
                    : localHealth === 'healthy' || localHealth === 'degraded'
                      ? t('torrserver.local.disable')
                      : t('torrserver.local.enable')
                }
                variant="ghost"
                onPress={onToggleLocalEngine}
                padHorizontal={8}
              />
            </View>
          </View>
          {localError ? (
            <Text style={styles.errorText}>{t('torrserver.local.error')}</Text>
          ) : null}
        </View>
      ) : null}

      {rows.map((row) => (
        <View key={row.sourceId} style={styles.sourceRow}>
          <View style={styles.sourceHead}>
            <View
              style={[
                styles.dot,
                row.statusKey === 'torrserver.status.ok'
                  ? { backgroundColor: colors.ok }
                  : styles.dotOutline,
              ]}
            />
            <Text style={styles.rowTitle} numberOfLines={1}>
              {row.title}
            </Text>
            {/* §5.4 UI tweak: kind·status moved into the head row right after
                the title (title flex:1 -> right-aligned); STATUS_COLOR kept. */}
            <Text
              style={[
                styles.rowStatus,
                { color: STATUS_COLOR[row.statusKey] ?? colors.muted },
              ]}
              numberOfLines={1}
            >
              {t(row.kindLabelKey)} · {t(row.statusKey)}
            </Text>
            {row.isActive ? (
              <Text style={[styles.rowStatus, { color: colors.ok }]}>
                {t('torrserver.row.active')}
              </Text>
            ) : null}
          </View>
          <Text style={styles.rowSubtitle} numberOfLines={1}>
            {row.subtitle}
          </Text>
          {editing !== null && editing.sourceId === row.sourceId ? (
            // §5.4: the inline edit form replaces the action row while open
            // (name + URL inputs, Save/Cancel; inputRow precedent).
            <View style={styles.editBlock}>
              <View style={styles.inputRow}>
                <View style={styles.inputFlex}>
                  <OmpInput
                    placeholder={t('torrserver.edit.name')}
                    value={editing.instanceName}
                    accessibilityLabel={editProblemLabel}
                    onChangeText={(instanceName) => {
                      setEditing((current) =>
                        current === null ? current : { ...current, instanceName },
                      );
                      // Clear the missing-field feedback once corrected.
                      if (instanceName.trim() !== '' && editing.baseUrl.trim() !== '') {
                        setEditMissing(false);
                      }
                    }}
                    onClear={() =>
                      setEditing((current) =>
                        current === null ? current : { ...current, instanceName: '' },
                      )
                    }
                  />
                </View>
              </View>
              <View style={styles.inputRow}>
                <View style={styles.inputFlex}>
                  <OmpInput
                    placeholder={t('torrserver.edit.url')}
                    value={editing.baseUrl}
                    accessibilityLabel={editProblemLabel}
                    onChangeText={(baseUrl) => {
                      setEditing((current) =>
                        current === null ? current : { ...current, baseUrl },
                      );
                      if (baseUrl.trim() !== '' && editing.instanceName.trim() !== '') {
                        setEditMissing(false);
                      }
                    }}
                    onClear={() =>
                      setEditing((current) =>
                        current === null ? current : { ...current, baseUrl: '' },
                      )
                    }
                  />
                </View>
              </View>
              <View style={styles.rowActions}>
                <View style={styles.rowAction}>
                  <OmpButton
                    label={t('torrserver.edit.save')}
                    onPress={onSaveEdit}
                    padHorizontal={8}
                  />
                </View>
                <View style={styles.rowAction}>
                  <OmpButton
                    label={t('torrserver.edit.cancel')}
                    variant="ghost"
                    onPress={onCancelEdit}
                    padHorizontal={8}
                  />
                </View>
              </View>
              {editProblemLabel !== undefined ? (
                <Text style={styles.errorText}>{editProblemLabel}</Text>
              ) : null}
            </View>
          ) : (
            <View style={styles.rowActions}>
              <View style={styles.rowAction}>
                <OmpButton
                  label={t('torrserver.select')}
                  onPress={() => onSelect(row)}
                  padHorizontal={8}
                />
              </View>
              <View style={styles.rowAction}>
                <OmpButton
                  label={t('torrserver.rename')}
                  variant="ghost"
                  onPress={() => onEditSource(row)}
                  padHorizontal={8}
                />
              </View>
              {row.isRemovable ? (
                <View style={styles.rowAction}>
                  <OmpButton
                    label={t('torrserver.remove')}
                    variant="ghost"
                    onPress={() => onRemove(row.sourceId)}
                    padHorizontal={8}
                  />
                </View>
              ) : null}
            </View>
          )}
        </View>
      ))}

      {/* §5.4 UI tweak: «Найти в сети» moved below the source list (owner
          decision): it refreshes the list the user is looking at. */}
      <OmpButton label={t('torrserver.search')} onPress={() => void loadAll()} />

      {/* Task 3 parsers-search section (spec §4): billing registry -> enabled
          parsers -> searchParsers; client-side sort chips (default date desc);
          «Скачать» hands the magnet to the selected TorrServer source.
          Inline-form pattern: the open button reveals the form. */}
      {!searchOpen ? (
        <OmpButton
          label={t('torrserver.search.title')}
          onPress={() => setSearchOpen(true)}
        />
      ) : (
        <View style={styles.searchBlock}>
          <View style={styles.inputRow}>
            <View style={styles.inputFlex}>
              <OmpInput
                placeholder={t('torrserver.search.placeholder')}
                value={searchQuery}
                onChangeText={setSearchQuery}
                onClear={() => setSearchQuery('')}
              />
            </View>
            <View style={styles.addButton}>
              <OmpButton
                label={t('torrserver.search.submit')}
                onPress={onSearch}
                padHorizontal={8}
              />
            </View>
          </View>
          {searchBusy ? (
            <Text style={styles.hint}>{t('torrserver.search.pending')}</Text>
          ) : null}
          {searchOutcome !== null && searchOutcome.failedParsers.length > 0 ? (
            <Text style={styles.errorText}>{t('torrserver.search.partial')}</Text>
          ) : null}
          {searchError ? (
            // Greptile/CodeRabbit PR #91: registry unavailable - retryable
            // error (same row pattern as the probe-failed state); previous
            // results stay visible above/below instead of "nothing found".
            <View style={styles.probeFailedRow}>
              <Text style={styles.errorText}>{t('torrserver.search.registryError')}</Text>
              <OmpButton
                label={t('torrserver.trust.retry')}
                variant="ghost"
                onPress={() => void onSearch()}
                padHorizontal={8}
              />
            </View>
          ) : null}
          {searchOutcome === null ? null : searchOutcome.results.length === 0 ? (
            // Completed search with an empty result set (a busy re-search
            // keeps the previous state visible instead of flashing empty;
            // a registry error shows its own banner, not "nothing found").
            searchBusy || searchError ? null : (
              <Text style={styles.hint}>{t('torrserver.search.empty')}</Text>
            )
          ) : (
            <>
              <View style={styles.sortRow}>
                {SORT_KEYS.map((key) => (
                  <Pressable
                    key={key}
                    onPress={() => onSortChip(key)}
                    style={[
                      styles.sortChip,
                      key === effectiveSortKey ? styles.sortChipActive : null,
                    ]}
                    // Mobile UI audit FIX-7: active sort chip exposed to
                    // screen readers (e3c0652 pattern: role + selected).
                    accessibilityRole="button"
                    accessibilityState={{ selected: key === effectiveSortKey }}
                  >
                    <Text
                      style={[
                        styles.sortChipText,
                        key === effectiveSortKey ? styles.sortChipTextActive : null,
                      ]}
                    >
                      {t(`torrserver.search.sort.${key}`)}
                    </Text>
                  </Pressable>
                ))}
              </View>
              {visibleResults(sortedResults, resultsShown).map((result) => (
                <View key={result.id} style={styles.resultRow}>
                  <Text style={styles.resultTitle} numberOfLines={2}>
                    {result.title}
                  </Text>
                  <Text style={styles.resultMeta} numberOfLines={1}>
                    {resultMeta(result)}
                  </Text>
                  {/* «Скачать» disabled look while the result has no magnet
                      (!canDownload) or another handoff is in flight; the
                      handler re-checks both (Pressable has no disabled). */}
                  <Pressable
                    onPress={() => onDownload(result)}
                    style={({ pressed }) => [
                      styles.downloadButton,
                      result.canDownload && downloadBusyId === null
                        ? null
                        : styles.downloadButtonDisabled,
                      pressed ? { opacity: 0.85 } : null,
                    ]}
                  >
                    <Text style={styles.downloadButtonText}>
                      {t('torrserver.search.download')}
                    </Text>
                  </Pressable>
                  {downloadFeedback !== null && downloadFeedback.id === result.id ? (
                    <Text
                      style={
                        downloadFeedback.status === 'added'
                          ? styles.successText
                          : styles.errorText
                      }
                    >
                      {downloadFeedback.status === 'added'
                        ? t('torrserver.search.added')
                        : downloadFeedback.status === 'no_source'
                          ? t('torrserver.search.noSource')
                          : t('torrserver.search.error')}
                    </Text>
                  ) : null}
                </View>
              ))}
              {/* Mobile UI audit FIX-9: cap control (WatchSheet pattern) -
                  hidden while a handoff is in flight (downloadBusyId). */}
              {downloadBusyId === null && sortedResults.length > resultsShown ? (
                <OmpButton
                  label={`Показать ещё (${String(sortedResults.length - resultsShown)})`}
                  padHorizontal={16}
                  onPress={() => setResultsShown((shown) => shown + RESULT_RENDER_CAP)}
                />
              ) : null}
            </>
          )}
        </View>
      )}

      {bindings !== undefined ? (
        <View style={styles.bindBlock}>
          <Text style={styles.label}>{t('torrserver.bind.title')}</Text>
          {currentSsid === null || currentSsid === undefined ? (
            <Text style={styles.hint}>{t('torrserver.bind.ssid_unavailable')}</Text>
          ) : rows.some((row) => row.isActive) ? (
            <OmpButton
              label={t('torrserver.bind.action')}
              onPress={onBindCurrentNetwork}
              variant="ghost"
              padHorizontal={8}
            />
          ) : null}
          {bindingList.length === 0 ? (
            <Text style={styles.hint}>{t('torrserver.bind.empty')}</Text>
          ) : (
            bindingList.map((binding) => (
              <View key={binding.ssid} style={styles.bindingRow}>
                <Text style={styles.bindingText} numberOfLines={1}>
                  {bindingLabel(binding)}
                </Text>
                <OmpButton
                  label={t('torrserver.bind.unbind')}
                  variant="ghost"
                  onPress={() => onUnbind(binding.ssid)}
                  padHorizontal={8}
                />
              </View>
            ))
          )}
        </View>
      ) : null}

      <Text style={styles.warning}>{t('torrserver.warning')}</Text>

      <Text style={styles.label}>{t('torrserver.manual')}</Text>
      <View style={styles.inputRow}>
        <View style={styles.inputFlex}>
          <OmpInput
            placeholder={t('torrserver.manual.placeholder')}
            value={manualUrl}
            onChangeText={setManualUrl}
            onClear={() => setManualUrl('')}
          />
        </View>
        <View style={styles.addButton}>
          <OmpButton label={t('torrserver.add')} onPress={onAddManual} padHorizontal={8} />
        </View>
      </View>
      {manualError ? (
        <Text style={styles.errorText}>{t('torrserver.manual.invalid')}</Text>
      ) : null}
      {discovery === undefined ? (
        // Task 11 carry (task 16): manual add without an injected discovery
        // is inert - surface it instead of a silent no-op.
        <Text style={styles.hint}>{t('torrserver.manual.unavailable')}</Text>
      ) : null}

      <Text style={styles.label}>{t('omp.backend.title')}</Text>
      {authed ? (
        <View style={styles.authBlock}>
          <Text style={styles.hint}>{t('omp.backend.authed')}</Text>
          <OmpButton
            label={t('omp.backend.logout')}
            variant="ghost"
            onPress={onLogout}
            disabled={logoutBusy}
            loading={logoutBusy}
          />
        </View>
      ) : (
        <View style={styles.authBlock}>
          <Text style={styles.hint}>{t('omp.backend.not_authed')}</Text>
          <View style={styles.inputRow}>
            <View style={styles.inputFlex}>
              <OmpInput
                placeholder={t('omp.backend.url.placeholder')}
                value={ompUrl}
                onChangeText={setOmpUrl}
                onClear={() => setOmpUrl('')}
              />
            </View>
            <OmpButton label={t('omp.backend.save')} onPress={onSaveOmpUrl} padHorizontal={8} />
          </View>
          <View style={styles.inputRow}>
            <View style={styles.inputFlex}>
              <OmpInput
                placeholder={t('omp.backend.email.placeholder')}
                value={email}
                onChangeText={setEmail}
                onClear={() => setEmail('')}
              />
            </View>
            <OmpButton label={t('omp.backend.send_code')} onPress={onSendCode} padHorizontal={8} />
          </View>
          <View style={styles.inputRow}>
            <View style={styles.inputFlex}>
              <OmpInput
                placeholder={t('omp.backend.code.placeholder')}
                value={code}
                onChangeText={setCode}
                onClear={() => setCode('')}
              />
            </View>
            <OmpButton label={t('omp.backend.verify')} onPress={onVerifyCode} padHorizontal={8} />
          </View>
        </View>
      )}
      {authError !== null ? (
        <Text style={styles.errorText}>{t(authError)}</Text>
      ) : null}
      {deviceAccountConflict ? (
        <Text style={styles.errorText}>
          {t('omp.backend.sync.device_conflict')}
        </Text>
      ) : null}

      <OmpButton
        label="Установить на устройство"
        onPress={() => onConnected('demo')}
      />

      {/* Task 16 (spec §5): TorrServe APK handoff - official releases page,
          no hardcoded version; a failed open stays visible + retryable. */}
      <OmpButton
        label={t('torrserver.handoff')}
        variant="ghost"
        onPress={onHandoff}
      />
      {handoffError ? (
        <Text style={styles.errorText}>{t('torrserver.handoff.error')}</Text>
      ) : null}

      <Text style={styles.label}>Аккаунт</Text>
      <Text style={styles.accountText}>Telegram: не привязан</Text>
      {/* Mobile UI audit FIX-8: placeholder until the Telegram account
          binding feature lands - disabled + dimmed so the control reads as
          inert. OmpButton has no disabled prop, so this Pressable mirrors
          the primary button geometry (radius.sm, same as OmpButton),
          same pattern as downloadButton above. */}
      <Pressable disabled style={styles.telegramPlaceholderButton}>
        <Text style={styles.telegramPlaceholderText}>Привязать Telegram</Text>
      </Pressable>
      <OmpButton label="Сохранить" onPress={() => onConnected('demo')} />
      </ScrollView>

      {update !== null ? (
        <View style={styles.overlay}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>Доступно обновление TorrServer</Text>
            <Text style={styles.modalSubtitle}>
              Вышла новая версия {update.tag} - обновите TorrServer.
            </Text>
            <OmpButton
              label="Обновить"
              onPress={() => {
                void (async () => {
                  setUpdateError(false);
                  try {
                    // CodeRabbit PR #79: the seen-version tag is saved only
                    // after a successful handoff, so a failed open stays
                    // retryable instead of silently consuming this release.
                    await Linking.openURL(update.url);
                  } catch {
                    setUpdateError(true);
                    return;
                  }
                  await saveSeenVersion(update.tag).catch(() => undefined);
                  setUpdate(null);
                })();
              }}
            />
            {updateError ? (
              <Text style={styles.modalError}>Не удалось открыть страницу релиза</Text>
            ) : null}
            <Pressable style={styles.modalCancel} onPress={dismissUpdate}>
              <Text style={styles.modalCancelText}>Пропустить</Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {trustTarget !== null ? (
        // Task 13 self_signed confirmation - same overlay/card pattern as the
        // update modal; «Доверять» is the only trust-writing action (ADR-018).
        <View style={styles.overlay}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>{t('torrserver.trust.title')}</Text>
            <Text style={styles.modalSubtitle}>{trustTarget.label}</Text>
            <Text style={styles.fingerprintLabel}>{t('torrserver.trust.fingerprint')}</Text>
            <Text style={styles.fingerprint} selectable>
              {trustTarget.fingerprint}
            </Text>
            <OmpButton
              label={trustBusy ? t('torrserver.trust.pending') : t('torrserver.trust.confirm')}
              onPress={onTrust}
            />
            {trustError ? (
              <Text style={styles.modalError}>{t('torrserver.trust.error')}</Text>
            ) : null}
            <Pressable style={styles.modalCancel} onPress={dismissTrust}>
              <Text style={styles.modalCancelText}>{t('torrserver.trust.cancel')}</Text>
            </Pressable>
          </View>
        </View>
      ) : null}
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  // Greptile PR #85 F5: the container's padding/gap moved into the scroll
  // content so the keyboard-avoiding wrapper stays edge-to-edge.
  scroll: {
    flex: 1,
  },
  scrollContent: {
    paddingTop: 20,
    paddingHorizontal: 16,
    gap: 12,
  },
  title: {
    color: colors.text,
    fontSize: fontSize.title,
    fontWeight: fontWeight.bold,
    lineHeight: 24,
  },
  sourceRow: {
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    padding: 12,
    gap: 6,
  },
  sourceHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  dot: {
    width: 16,
    height: 16,
    borderRadius: 8,
  },
  dotOutline: {
    borderWidth: 2,
    borderColor: colors.muted,
  },
  rowTitle: {
    flex: 1,
    color: colors.text,
    fontSize: fontSize.lg,
    fontWeight: fontWeight.medium,
  },
  rowSubtitle: {
    color: colors.muted,
    fontSize: fontSize.base,
    fontWeight: fontWeight.regular,
  },
  rowStatus: {
    fontSize: fontSize.base,
    fontWeight: fontWeight.medium,
  },
  rowActions: {
    flexDirection: 'row',
    gap: 8,
  },
  rowAction: {
    flex: 1,
  },
  hint: {
    color: colors.muted,
    fontSize: fontSize.base,
    fontWeight: fontWeight.regular,
  },
  errorText: {
    color: colors.accent,
    fontSize: fontSize.base,
    fontWeight: fontWeight.regular,
    lineHeight: 14,
  },
  warning: {
    color: colors.accent,
    fontSize: fontSize.base,
    fontWeight: fontWeight.regular,
    lineHeight: 14,
  },
  label: {
    color: colors.muted,
    fontSize: fontSize.base,
    fontWeight: fontWeight.semibold,
  },
  inputRow: {
    flexDirection: 'row',
    gap: 16,
  },
  // Task 16: probe-failed banner (message + retry button on one row).
  probeFailedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  inputFlex: {
    flex: 1,
  },
  addButton: {
    width: 96,
  },
  // Parsers+billing §5.4: inline per-source edit form (name + URL inputs,
  // Save/Cancel buttons) replacing the row actions while open.
  editBlock: {
    gap: 8,
  },
  // Task 3 parsers-search section: inline form + sort chips + result rows
  // (same surface-row pattern as sourceRow/bindingRow).
  searchBlock: {
    gap: 8,
  },
  sortRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  sortChip: {
    backgroundColor: colors.bg,
    borderRadius: radius.sm,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  sortChipActive: {
    backgroundColor: colors.surface,
  },
  sortChipText: {
    color: colors.muted,
    fontSize: fontSize.base,
    fontWeight: fontWeight.medium,
  },
  sortChipTextActive: {
    color: colors.accent,
  },
  resultRow: {
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    padding: 12,
    gap: 6,
  },
  resultTitle: {
    color: colors.text,
    fontSize: fontSize.lg,
    fontWeight: fontWeight.medium,
  },
  resultMeta: {
    color: colors.muted,
    fontSize: fontSize.base,
    fontWeight: fontWeight.regular,
  },
  successText: {
    color: colors.ok,
    fontSize: fontSize.base,
    fontWeight: fontWeight.regular,
    lineHeight: 14,
  },
  // «Скачать» per result: OmpButton primary geometry, but it needs a
  // DISABLED look (!canDownload / another handoff busy) and OmpButton has no
  // disabled prop, so this Pressable mirrors the button style + dimming.
  downloadButton: {
    height: 44,
    backgroundColor: colors.accent,
    borderRadius: radius.md,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
  },
  downloadButtonDisabled: {
    opacity: 0.4,
  },
  downloadButtonText: {
    color: colors.onAccent,
    fontSize: fontSize.xl,
    fontWeight: fontWeight.semibold,
  },
  authBlock: {
    gap: 8,
  },
  // Task 14 «Привязка к сети»: same surface-row pattern as sourceRow,
  // tighter (label + ghost unbind per binding).
  bindBlock: {
    gap: 8,
  },
  bindingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  bindingText: {
    flex: 1,
    color: colors.text,
    fontSize: fontSize.base,
    fontWeight: fontWeight.regular,
  },
  accountText: {
    color: colors.muted,
    fontSize: fontSize.lg,
    fontWeight: fontWeight.regular,
  },
  // Mobile UI audit FIX-8: placeholder «Привязать Telegram» - primary-button
  // geometry (radius.sm, same as OmpButton) dimmed to 0.45 so the
  // inert control reads as disabled until the feature lands.
  telegramPlaceholderButton: {
    height: 44,
    backgroundColor: colors.accent,
    borderRadius: radius.sm,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
    opacity: 0.45,
  },
  telegramPlaceholderText: {
    color: colors.onAccent,
    fontSize: fontSize.xl,
    fontWeight: fontWeight.semibold,
  },
  // Update modal - same overlay/card pattern as AuthModal (owner 2026-12-25).
  overlay: {
    ...StyleSheet.absoluteFill,
    backgroundColor: colors.overlay,
    justifyContent: 'flex-start',
  },
  modalCard: {
    marginTop: 248,
    marginHorizontal: 16,
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    padding: 16,
    gap: 12,
  },
  modalTitle: {
    color: colors.text,
    fontSize: fontSize.xxl,
    fontWeight: fontWeight.bold,
    lineHeight: 19,
  },
  modalSubtitle: {
    color: colors.muted,
    fontSize: fontSize.base,
    fontWeight: fontWeight.regular,
  },
  fingerprintLabel: {
    color: colors.muted,
    fontSize: fontSize.base,
    fontWeight: fontWeight.semibold,
  },
  fingerprint: {
    color: colors.text,
    fontSize: fontSize.base,
    fontFamily: 'monospace',
    lineHeight: 18,
  },
  modalCancel: {
    height: 44,
    backgroundColor: colors.bg,
    borderRadius: radius.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modalError: {
    color: colors.accent,
    fontSize: fontSize.base,
    lineHeight: 14,
  },
  modalCancelText: {
    color: colors.muted,
    fontSize: fontSize.xl,
    fontWeight: fontWeight.semibold,
  },
});