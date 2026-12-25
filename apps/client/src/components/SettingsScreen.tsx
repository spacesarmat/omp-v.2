// Settings screen (app shell plan Task 6, decision 6). First real screen:
// language selection (ru/en). Selecting a language writes through the
// settings store; App recreates the translator on the settings subscription
// and every label re-renders immediately (acceptance criterion 4).
//
// Storage: the store persists to localStorage under omp.settings.v1
// (settings.ts); corrupt/unavailable storage degrades to memory-only
// without breaking the UI (settings.test.ts).

import { useState, useEffect, useRef } from 'preact/hooks';
import { DeviceRegistrationError, type ExportBundle } from '@omp/userdata';
import type { Language, SettingsStore } from '../settings/settings';
import { SETTINGS_MODULES } from '../settings/modules';
import type { Translate } from '../i18n/i18n';
import type { BackendServices } from '../services/backend';
import type { LogoutOutcome, UserDataSyncServices } from '../services/userDataSync';
import { shouldShowSummary, summarizeBackup } from '../services/backupDelivery';
import { createQrMatrix } from '../qr';
import { APP_VERSION } from '../version';
import { listActiveProfiles } from '../services/profilesList';
import type { Platform } from '../platform/platform';
import type { FormFocusModel } from '../navigation/form-focus';
import { TmdbSettingsSection } from './TmdbSettings';
import { TorrServerSection } from './TorrServerSection';
import type { TorrServerDiscovery } from '../services/torrserverDiscovery';

// Language options (ru/en). Exported: Shell's d-pad key handling cycles
// these on the Settings screen (CodeRabbit finding, PR #14), so the list
// stays a single source of truth.
export const LANGUAGES: Language[] = ['ru', 'en'];

export interface SettingsScreenProps {
  settings: SettingsStore;
  language: Language;
  translate: Translate;
  services: BackendServices;
  // User-data sync service (ADR-030 slice 2): threaded now so the wiring
  // commits stay atomic; the export UI lands in Task 13.
  sync: UserDataSyncServices;
  // Logout-flow navigation gate (Greptile PR #69): Shell holds ALL route
  // changes while the drain/warning flow is active — leaving Settings
  // mid-flow would unmount the flow state and lose the 'unpushed' warning
  // while the session stays signed in. Active flag reported to Shell.
  onLogoutFlowChange: (active: boolean) => void;
  // Host platform (desktop vs tv/mobile export path): threaded now, used
  // by Task 13.
  platform: Platform;
  onLoggedOut: () => void;
  formFocus: FormFocusModel;
  // TorrServer discovery wiring (ADR-033 slice): threaded from App like
  // sync; the settings section renders it.
  torrserver: TorrServerDiscovery;
}

export function SettingsScreen(props: SettingsScreenProps) {
  const backendConfig = props.services.config;
  const [backendUrl, setBackendUrl] = useState(backendConfig.get().baseUrl);
  const [saveStatus, setSaveStatus] = useState<'ok' | 'invalid' | null>(null);
  const [saveBusy, setSaveBusy] = useState(false);
  const [regStatus, setRegStatus] = useState<'idle' | 'pending' | 'ok' | 'error' | 'conflict'>('idle');
  // Logout sync flow (ADR-030 slice 2, design §6.3): drain status, the
  // unpushed-remainder warning and the backup export overlay.
  const [logoutBusy, setLogoutBusy] = useState(false);
  const [logoutOutcome, setLogoutOutcome] = useState<LogoutOutcome | null>(null);
  // Export double-fire guard (review finding): one export in flight at a
  // time; both unpushed-block buttons disable while it runs.
  const [exportBusy, setExportBusy] = useState(false);
  // Overlay content for tv/mobile: exactly one of text (full JSON) / summary.
  const [exportState, setExportState] = useState<{ text: string | null; summary: string | null } | null>(null);
  const [exportedShown, setExportedShown] = useState(false);
  // DOM refs for the form focus scope (data-tv-focus ring on TV).
  const logoutRef = useRef<HTMLButtonElement | null>(null);
  const serverUrlRef = useRef<HTMLInputElement | null>(null);
  const saveRef = useRef<HTMLButtonElement | null>(null);
  const exportRef = useRef<HTMLButtonElement | null>(null);
  const withoutExportRef = useRef<HTMLButtonElement | null>(null);
  const exportCloseRef = useRef<HTMLButtonElement | null>(null);
  // Overlay mirror refs (CodeRabbit PR #69): formControls() and the overlay
  // keydown listener read these refs, so they never see a stale overlay
  // state between render and key events.
  const exportStateRef = useRef<{ text: string | null; summary: string | null } | null>(null);
  const preRef = useRef<HTMLPreElement | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  // syncError surfaced in Settings (follow-up key): read once on mount — the
  // service records start/logout failures fail-safe; null = nothing to show.
  const [syncErrorShown, setSyncErrorShown] = useState(false);
  // Re-pairing (ADR-021): started from the conflict card; the run state
  // (pairingId/pollSecret) lives in a ref so the poll loop's cancellation
  // flag and the cancel button read current values without re-render races.
  const [pairingState, setPairingState] = useState<
    'idle' | 'starting' | 'waiting' | 'expired' | 'done' | 'error' | 'cancelled'
  >('idle');
  const [pairingError, setPairingError] = useState<string | null>(null);
  const [pairingQrPayload, setPairingQrPayload] = useState('');
  const [pairingUserCode, setPairingUserCode] = useState('');
  const pairingRunRef = useRef<{ pairingId: string; pollSecret: string } | null>(null);
  const pairingCancelFlagRef = useRef(false);
  // Run-token invalidation: unmount/logout/newer run cancel the loop and
  // block its approved outcome from touching shared registration state
  // (Greptile PR #75).
  const pairingRunTokenRef = useRef<{ cancelled: boolean } | null>(null);
  const pairingStartRef = useRef<HTMLButtonElement | null>(null);
  const pairingCancelRef = useRef<HTMLButtonElement | null>(null);
  const pairingRefreshRef = useRef<HTMLButtonElement | null>(null);
  // Companion approval (desktop/mobile, approving side): userCode -> preview
  // -> profile pick -> approve/cancel. State is mount-local; the session
  // account's store provides the profiles via profilesList.
  const [companionState, setCompanionState] = useState<
    'idle' | 'checking' | 'ready' | 'approving' | 'approved' | 'rejected' | 'error'
  >('idle');
  const [companionUserCode, setCompanionUserCode] = useState('');
  const [companionPreview, setCompanionPreview] = useState<{
    pairingId: string;
    deviceName: string;
    platform: string;
    expiresAt: string;
  } | null>(null);
  const [companionProfiles, setCompanionProfiles] = useState<
    Array<{ profileId: string; name: string }>
  >([]);
  const [companionProfileId, setCompanionProfileId] = useState('');
  const [companionError, setCompanionError] = useState<string | null>(null);
  const companionCodeRef = useRef<HTMLInputElement | null>(null);
  const companionCheckRef = useRef<HTMLButtonElement | null>(null);
  const companionProfileRef = useRef<HTMLSelectElement | null>(null);
  const companionApproveRef = useRef<HTMLButtonElement | null>(null);
  const companionRejectRef = useRef<HTMLButtonElement | null>(null);
  // TorrServer section's d-pad control collector (review MAJOR-2): the
  // section registers a live-DOM collector here; formControls() folds it in.
  const torrserverControlsRef = useRef<(() => HTMLElement[]) | null>(null);

  function handleCompanionCheck(): void {
    const code = companionUserCode.replace(/\D/g, '');
    if (code.length === 0) {
      setCompanionError('pairing_code_invalid');
      return;
    }
    setCompanionState('checking');
    setCompanionError(null);
    props.services.pairing
      .preview(code)
      .then(function (res): void | Promise<void> {
        if ('status' in res) {
          const rejected = res as {
            status: string;
            code: string;
          };
          setCompanionError(rejected.code);
          setCompanionState('rejected');
          return;
        }
        setCompanionPreview({
          pairingId: res.pairingId,
          deviceName: res.deviceName,
          platform: res.platform,
          expiresAt: res.expiresAt,
        });
        const session = props.services.session.get();
        const accountId = session === null ? '' : session.accountId;
        // RETURN the profile promise into this chain: a detached rejection
        // left companionState stuck at 'checking' forever (Greptile PR #75).
        return listActiveProfiles(accountId).then(function (profiles): void {
          setCompanionProfiles(profiles);
          setCompanionProfileId(profiles.length > 0 ? profiles[0]!.profileId : '');
          setCompanionState('ready');
        });
      })
      .catch(function (error: unknown): void {
        setCompanionError(String(error).slice(0, 120));
        setCompanionState('error');
      });
  }

  function handleCompanionApprove(): void {
    const preview = companionPreview;
    if (preview === null || companionProfileId === '') {
      return;
    }
    setCompanionState('approving');
    props.services.pairing
      .approve(preview.pairingId, companionProfileId)
      .then(function (): void {
        setCompanionState('approved');
      })
      .catch(function (error: unknown): void {
        setCompanionError(String(error).slice(0, 120));
        setCompanionState('error');
      });
  }

  function handleCompanionReject(): void {
    const preview = companionPreview;
    if (preview === null) {
      return;
    }
    // Wait for the cancel to succeed before leaving 'ready': a network
    // failure or server refusal must be VISIBLE (the request stays active —
    // silently clearing the preview told the user the pairing was dead
    // while it was not, Greptile PR #75).
    setCompanionState('approving');
    props.services.pairing
      .cancel(preview.pairingId, '')
      .then(function (): void {
        handleCompanionReset();
      })
      .catch(function (error: unknown): void {
        setCompanionError(String(error).slice(0, 120));
        setCompanionState('error');
      });
  }

  function formControls(): HTMLElement[] {
    // Overlay open: restrict the d-pad scope to the overlay's Close button
    // (CodeRabbit PR #69) — arrows must not move through the covered,
    // disabled Settings controls behind it.
    if (exportStateRef.current !== null) {
      const out: HTMLElement[] = [];
      if (exportCloseRef.current !== null) {
        out.push(exportCloseRef.current);
      }
      return out;
    }
    const out: HTMLElement[] = [];
    const push = (el: HTMLElement | null | undefined) => {
      if (el !== null && el !== undefined) {
        out.push(el);
      }
    };
    push(logoutRef.current);
    push(serverUrlRef.current);
    push(saveRef.current);
    // Conditional controls (unpushed block / overlay): registered the same
    // null-safe way; the refs are null while the controls are not rendered.
    push(exportRef.current);
    push(withoutExportRef.current);
    push(exportCloseRef.current);
    // Re-pairing controls (conflict card / pairing screen): registered the
    // same null-safe way — the refs are null while not rendered.
    push(pairingStartRef.current);
    push(pairingCancelRef.current);
    push(pairingRefreshRef.current);
    push(companionCodeRef.current);
    push(companionCheckRef.current);
    push(companionProfileRef.current);
    push(companionApproveRef.current);
    push(companionRejectRef.current);
    // TorrServer section controls (registered by the section component).
    const torrserverCollect = torrserverControlsRef.current;
    if (torrserverCollect !== null) {
      const els = torrserverCollect();
      for (let i = 0; i < els.length; i += 1) {
        push(els[i]);
      }
    }
    return out;
  }

  useEffect(() => {
    // Register this screen's controls with the shared form focus model so
    // Shell's d-pad handler can route to them (Greptile P1).
    props.formFocus.setQuery(formControls);
  }, [props.formFocus]);

  useEffect(() => {
    // Invalidate a pending re-pairing run when the screen unmounts: without
    // this the loop would act on registration state after the screen is
    // gone (Greptile PR #75).
    return function (): void {
      if (pairingRunTokenRef.current !== null) {
        pairingRunTokenRef.current.cancelled = true;
      }
      pairingCancelFlagRef.current = true;
    };
  }, []);

  useEffect(() => {
    // Surface the service's last sync failure (start/logout) once when the
    // screen mounts: fail-safe errors were invisible until now.
    if (props.sync.getSyncError() !== null) {
      setSyncErrorShown(true);
    }
  }, [props.sync]);

  function handleRebindStart(): void {
    setPairingError(null);
    setPairingState('starting');
    // Run token: invalidates THIS run on unmount/logout/cancel — a stale
    // loop's approved outcome must not act on shared registration state
    // (Greptile PR #75).
    const runToken: { cancelled: boolean } = { cancelled: false };
    pairingRunTokenRef.current = runToken;
    props.services.pairing
      .start({
        deviceName: 'OMP ' + props.platform,
        platform: props.platform,
        appVersion: APP_VERSION,
      })
      .then((res) => {
        if (runToken.cancelled) {
          return;
        }
        pairingRunRef.current = { pairingId: res.pairingId, pollSecret: res.pollSecret };
        pairingCancelFlagRef.current = false;
        setPairingQrPayload(res.qrPayload);
        setPairingUserCode(res.userCode);
        setPairingState('waiting');
        return props.services.pairing
          .pollLoop(res.pairingId, res.pollSecret, {
            intervalMs: 1500,
            timeoutMs: 300000,
            isCancelled: function (): boolean {
              return (
                pairingCancelFlagRef.current ||
                pairingRunTokenRef.current !== runToken
              );
            },
          })
          .then(function (loop: {
            outcome: string;
            token?: string;
          }): void | Promise<void> {
            if (runToken.cancelled || pairingRunTokenRef.current !== runToken) {
              // Superseded (unmount/logout/newer run): do not act on shared
              // registration state.
              return;
            }
            if (loop.outcome === 'approved') {
              // Re-paired: the backend issued a NEW device identity — the
              // per-install registration under the old id may STILL be
              // bound to the other account (Greptile PR #75). Register and
              // let the recorded error decide the visible state: success ->
              // done + sync restart; 409 again -> the conflict card
              // resurfaces honestly (the lifecycle-identity decision is
              // deferred to the owner).
              return props.services
                .ensureDeviceRegistered()
                .then(function (): void {
                  if (runToken.cancelled || props.services.getRegistrationError() !== null) {
                    setPairingState('idle');
                    return;
                  }
                  // Registration OK: restart sync — ensureDeviceRegistered
                  // only records the result, the listener only updates the
                  // screen; without an explicit start sync stays stopped
                  // until the 5-minute timer (Greptile PR #75).
                  props.sync.start('account-login');
                  setPairingState('done');
                });
            }
            if (loop.outcome === 'expired') {
              setPairingState('expired');
              return;
            }
            if (loop.outcome === 'cancelledByUser') {
              setPairingState('cancelled');
              return;
            }
            setPairingState('error');
            setPairingError('timeout');
          });
      })
      .catch(function (error: unknown): void {
        if (runToken.cancelled) {
          return;
        }
        setPairingError(String(error).slice(0, 120));
        setPairingState('error');
      });
  }

  function handleRebindCancel(): void {
    pairingCancelFlagRef.current = true;
    const run = pairingRunRef.current;
    if (run !== null) {
      props.services.pairing.cancel(run.pairingId, run.pollSecret).catch(
        function (): void {
          void 0;
        },
      );
    }
    setPairingState('cancelled');
  }

  function handleRebindRefresh(): void {
    handleRebindStart();
  }

  function handleCompanionReset(): void {
    setCompanionState('idle');
    setCompanionError(null);
    setCompanionPreview(null);
    setCompanionUserCode('');
  }

  useEffect(() => {
    // Overlay input scope (CodeRabbit PR #69 round 4): opening the backup
    // overlay locks the form focus scope (ArrowUp must not disengage back to
    // Shell navigation) and engages it with the Close button already
    // selected. Closing releases the lock and disengages.
    if (exportState === null) {
      return;
    }
    props.formFocus.setLocked(true);
    props.formFocus.engage(0);
    // DOM focus follows the d-pad ring (CodeRabbit PR #69 round 6): the
    // overlay is a modal dialog, so keyboard focus must start inside it.
    if (exportCloseRef.current !== null) {
      exportCloseRef.current.focus();
    }
    return () => {
      props.formFocus.setLocked(false);
      props.formFocus.reset();
    };
  }, [exportState, props.formFocus]);

  useEffect(() => {
    // Reflect registration state so pending/failure is visible (Greptile P2).
    // device_account_conflict (HTTP 409) gets its own status: the device is
    // bound to another account, re-pairing required (design §6.3). The
    // transport maps 409 to DeviceRegistrationTransportError, which extends
    // DeviceRegistrationError (@omp/userdata), so the instanceof check holds.
    const classify = (error: Error | null): 'pending' | 'ok' | 'error' | 'conflict' => {
      if (props.services.registrationPending()) {
        return 'pending';
      }
      if (error !== null) {
        return error instanceof DeviceRegistrationError &&
          error.code === 'device_account_conflict'
          ? 'conflict'
          : 'error';
      }
      return 'ok';
    };
    const unsubscribe = props.services.subscribeRegistration((error) => {
      setRegStatus(classify(error));
    });
    // Initialize from current state.
    setRegStatus(classify(props.services.getRegistrationError()));
    return unsubscribe;
  }, [props.services]);

  useEffect(() => {
    // Defensive release of the navigation gate (Greptile PR #69): if the
    // screen unmounts mid-flow, Shell must not stay gated forever.
    return () => {
      props.onLogoutFlowChange(false);
    };
  }, [props.onLogoutFlowChange]);

  // Remote scrolling of the backup overlay (CodeRabbit PR #69 round 4):
  // the <pre> scrolls internally; the summary <p> scrolls with the overlay
  // container. Scroll whichever region actually overflows.
  function scrollBackup(direction: number): void {
    const pre = preRef.current;
    const overlay = overlayRef.current;
    let target: HTMLElement | null = null;
    if (pre !== null && pre.scrollHeight > pre.clientHeight) {
      target = pre;
    } else if (overlay !== null && overlay.scrollHeight > overlay.clientHeight) {
      target = overlay;
    }
    if (target === null) {
      return;
    }
    const step = direction > 0 ? 48 : -48;
    const max = target.scrollHeight - target.clientHeight;
    target.scrollTop = Math.max(0, Math.min(target.scrollTop + step, max));
  }

  useEffect(() => {
    // Overlay input scope (CodeRabbit PR #69): Escape closes the overlay
    // (routes Back through closeExportOverlay instead of leaving Settings —
    // Shell's Escape is gated inert while the logout flow is active), and
    // Up/Down scroll the backup content — CSS overflow alone is not
    // remote-operable because Shell consumes arrow keys for focus. The
    // locked form scope above consumes those arrows without disengaging.
    if (exportState === null) {
      return;
    }
    function onOverlayKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeExportOverlay();
        return;
      }
      if (event.key === 'Tab') {
        // Native focus containment (CodeRabbit PR #69 round 6): the
        // overlay's only focusable control is Close — keep Tab focus inside
        // the dialog instead of reaching covered Settings controls.
        event.preventDefault();
        if (exportCloseRef.current !== null) {
          exportCloseRef.current.focus();
        }
        return;
      }
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        event.preventDefault();
        scrollBackup(event.key === 'ArrowDown' ? 1 : -1);
      }
    }
    window.addEventListener('keydown', onOverlayKeyDown);
    return () => {
      window.removeEventListener('keydown', onOverlayKeyDown);
    };
  }, [exportState]);

  function saveBackendUrl(): void {
    setSaveBusy(true);
    setSaveStatus(null);
    const ok = backendConfig.setBaseUrl(backendUrl);
    setSaveBusy(false);
    setSaveStatus(ok ? 'ok' : 'invalid');
  }

  // Logout flow (design §6.3): drain via sync.handleLogout() FIRST while the
  // token is still alive, then clear the session. 'cleared' -> straight to
  // logout; 'unpushed' -> inline warning block; the user decides: export the
  // backup or sign out without it. .then chains only (Chromium 53 baseline).
  function finishLogout(): void {
    props.onLogoutFlowChange(false);
    props.services.logout().then(() => {
      // spec §2: a logout failure (server-revoke network error, or a storage
      // clear that did not stick) is logged instead of swallowed. The user is
      // navigated to login either way; console is the sink because the client
      // has no logger and wiring in @omp/diagnostics would add a dependency.
      const logoutError = props.services.getLogoutError();
      if (logoutError !== null) {
        console.error('[omp] logout incomplete:', logoutError);
      }
      props.onLoggedOut();
    });
  }

  function handleLogout(): void {
    props.onLogoutFlowChange(true);
    setLogoutBusy(true);
    setLogoutOutcome(null);
    exportStateRef.current = null;
    setExportState(null);
    setExportedShown(false);
    props.sync.handleLogout().then(
      (outcome: LogoutOutcome) => {
        if (outcome.state === 'cleared') {
          finishLogout();
          return;
        }
        // Unpushed remainder: keep the block open; logout waits for the
        // user's export / logout-without-export decision.
        setLogoutOutcome(outcome);
        setLogoutBusy(false);
      },
      (error: unknown) => {
        // Defensive: the service never rejects (fail-safe invariant); if it
        // rejects, log and proceed to finishLogout - the screen unmounts.
        console.error('[omp] logout drain failed:', error);
        finishLogout();
      },
    );
  }

  // Desktop delivery: blob URL + <a download> (available in Chromium 53
  // desktop; design §1.3 - adapter primitives have no download/share).
  function downloadBackup(text: string): void {
    const session = props.services.session.get();
    const accountId = session !== null ? session.accountId : 'device';
    const blob = new Blob([text], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'omp-backup-' + accountId + '.json';
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    URL.revokeObjectURL(url);
  }

  // tv/mobile WebView has no file-save UI: read-only overlay. The summary
  // replaces the full JSON only over the ~200 KB threshold; an unparsable
  // text falls back to showing the raw text (never blocks logout).
  function deliverBackup(text: string): void {
    if (props.platform === 'desktop') {
      downloadBackup(text);
      setExportedShown(true);
      finishLogout();
      return;
    }
    let summary: string | null = null;
    if (shouldShowSummary(text)) {
      try {
        summary = summarizeBackup(JSON.parse(text) as ExportBundle);
      } catch (parseError: unknown) {
        console.error('[omp] backup summary failed:', parseError);
      }
    }
    exportStateRef.current = { text: summary === null ? text : null, summary: summary };
    setExportState({ text: summary === null ? text : null, summary: summary });
  }

  function exportAndFinish(): void {
    setExportBusy(true);
    props.sync.exportBackup().then(
      (text: string) => {
        deliverBackup(text);
      },
      (error: unknown) => {
        // Export failed: keep the unpushed block (retry or sign out without
        // export stay available); logout is never blocked.
        console.error('[omp] backup export failed:', error);
        setExportBusy(false);
      },
    );
  }

  // Overlay close: the backup was read; the logout proceeds now (tv/mobile -
  // finishing earlier would unmount the overlay before it is read).
  function closeExportOverlay(): void {
    exportStateRef.current = null;
    setExportState(null);
    finishLogout();
  }

  return (
    <section class="omp-screen omp-tv-focus-scope">
      <h1 class="omp-screen__title">
        {props.translate('nav.settings')}
      </h1>
      <div class="omp-settings">
        {/* Account section: registration status + logout (spec Task 8). */}
        <div class="omp-settings__section">
          <h2 class="omp-settings__label">
            {props.translate('settings.account')}
          </h2>
          <div class="omp-settings__row">
            <span
              class={
                regStatus === 'error' || regStatus === 'conflict'
                  ? 'omp-settings__text omp-settings__text--error'
                  : regStatus === 'pending'
                    ? 'omp-settings__text omp-settings__text--pending'
                    : 'omp-settings__text'
              }
            >
              {regStatus === 'pending'
                ? props.translate('settings.account.devicePending')
                : regStatus === 'conflict'
                  ? props.translate('settings.account.deviceConflict')
                  : regStatus === 'error'
                    ? props.translate('settings.account.deviceError')
                    : props.translate('settings.account.deviceOk')}
            </span>
            <button
              ref={logoutRef}
              type="button"
              class="omp-settings__button"
              disabled={logoutBusy || logoutOutcome !== null}
              onClick={handleLogout}
            >
              {props.translate('settings.account.logout')}
            </button>
          </div>
          {/* Re-pairing (ADR-021, re-pairing slice): the conflict card offers
              the pairing flow; the QR/code screen renders while waiting. */}
          {regStatus === 'conflict' && pairingState === 'idle' ? (
            <div class="omp-settings__row">
              <button
                ref={pairingStartRef}
                type="button"
                class="omp-login__button"
                onClick={handleRebindStart}
              >
                {props.translate('settings.pairing.rebind')}
              </button>
            </div>
          ) : null}
          {regStatus === 'conflict' &&
          (pairingState === 'cancelled' || pairingState === 'error') ? (
            <div class="omp-settings__row">
              {/* Retry keeps the recovery path reachable without leaving
                  Settings (Greptile PR #75: rejected/error states previously
                  hid every control). */}
              <button
                ref={pairingStartRef}
                type="button"
                class="omp-login__button"
                onClick={handleRebindRefresh}
              >
                {props.translate('settings.pairing.retry')}
              </button>
            </div>
          ) : null}
          {pairingState === 'starting' ? (
            <div class="omp-settings__row">
              <span class="omp-settings__text omp-settings__text--pending">
                {props.translate('settings.pairing.starting')}
              </span>
            </div>
          ) : null}
          {pairingState === 'waiting' ? (
            <div class="omp-settings__row omp-pairing">
              <span class="omp-settings__text">
                {props.translate('settings.pairing.hint')}
              </span>
              <table class="omp-pairing__qr">
                {(() => {
                  const qr = createQrMatrix(pairingQrPayload);
                  const rows = [];
                  for (let r = 0; r < qr.size; r += 1) {
                    const cells = [];
                    for (let c = 0; c < qr.size; c += 1) {
                      cells.push(
                        <td class={qr.get(r, c) ? 'omp-pairing__qr-dark' : 'omp-pairing__qr-light'} />,
                      );
                    }
                    rows.push(<tr>{cells}</tr>);
                  }
                  return rows;
                })()}
              </table>
              <span class="omp-pairing__code">{pairingUserCode}</span>
              <span class="omp-settings__text omp-settings__text--pending">
                {props.translate('settings.pairing.waiting')}
              </span>
              <button
                ref={pairingCancelRef}
                type="button"
                class="omp-settings__button"
                onClick={handleRebindCancel}
              >
                {props.translate('settings.pairing.cancel')}
              </button>
            </div>
          ) : null}
          {pairingState === 'expired' ? (
            <div class="omp-settings__row">
              <span class="omp-settings__text omp-settings__text--error">
                {props.translate('settings.pairing.expired')}
              </span>
              <button
                ref={pairingRefreshRef}
                type="button"
                class="omp-settings__button"
                onClick={handleRebindRefresh}
              >
                {props.translate('settings.pairing.refresh')}
              </button>
            </div>
          ) : null}
          {pairingState === 'done' ? (
            <div class="omp-settings__row">
              <span class="omp-settings__text omp-settings__text--ok">
                {props.translate('settings.pairing.done')}
              </span>
            </div>
          ) : null}
          {pairingState === 'cancelled' ? (
            <div class="omp-settings__row">
              <span class="omp-settings__text omp-settings__text--error">
                {props.translate('settings.pairing.cancelled')}
              </span>
            </div>
          ) : null}
          {pairingState === 'error' ? (
            <div class="omp-settings__row">
              <span class="omp-settings__text omp-settings__text--error">
                {props.translate('settings.pairing.error')}
                {pairingError !== null ? ' ' + pairingError : ''}
              </span>
            </div>
          ) : null}
          {syncErrorShown ? (
            <div class="omp-settings__row">
              {/* syncError surfaced (follow-up key): the last start/logout
                  failure recorded fail-safe by the service. */}
              <span class="omp-settings__text omp-settings__text--error">
                {props.translate('settings.account.syncError')}
              </span>
            </div>
          ) : null}
        </div>
        {/* Companion approval (ADR-021 approving side): desktop/mobile with a
            session enter the code from the pairing device, preview shows the
            device fields, approve binds the selected profile (backend 422
            without a profile). Reject cancels without the secret path. */}
        <div class="omp-settings__section">
          <h2 class="omp-settings__label">
            {props.translate('settings.pairing.companion.title')}
          </h2>
          {companionState === 'idle' ||
          companionState === 'rejected' ||
          companionState === 'error' ? (
            <div class="omp-settings__row">
              <input
                ref={companionCodeRef}
                type="text"
                inputMode="numeric"
                class="omp-settings__input"
                placeholder={props.translate('settings.pairing.companion.codeLabel')}
                value={companionUserCode}
                onInput={(e) => {
                  setCompanionUserCode(
                    (e.target as HTMLInputElement).value,
                  );
                }}
              />
              <button
                ref={companionCheckRef}
                type="button"
                class="omp-settings__button"
                onClick={handleCompanionCheck}
              >
                {props.translate('settings.pairing.companion.check')}
              </button>
            </div>
          ) : null}
          {companionState === 'checking' ? (
            <div class="omp-settings__row">
              <span class="omp-settings__text omp-settings__text--pending">
                {props.translate('settings.pairing.waiting')}
              </span>
            </div>
          ) : null}
          {companionState === 'ready' && companionPreview !== null ? (
            <div class="omp-settings__row">
              <span class="omp-settings__text">
                {companionPreview.deviceName} ({companionPreview.platform})
              </span>
              <label class="omp-settings__label">
                {props.translate('settings.pairing.companion.profileLabel')}
              </label>
              <select
                ref={companionProfileRef}
                class="omp-settings__input"
                value={companionProfileId}
                onChange={(e) => {
                  setCompanionProfileId(
                    (e.target as HTMLSelectElement).value,
                  );
                }}
              >
                {companionProfiles.map(function (p) {
                  return (
                    <option key={p.profileId} value={p.profileId}>
                      {p.name}
                    </option>
                  );
                })}
              </select>
              <button
                ref={companionApproveRef}
                type="button"
                class="omp-settings__button"
                disabled={companionProfileId === ''}
                onClick={handleCompanionApprove}
              >
                {props.translate('settings.pairing.companion.approve')}
              </button>
              <button
                ref={companionRejectRef}
                type="button"
                class="omp-settings__button"
                onClick={handleCompanionReject}
              >
                {props.translate('settings.pairing.companion.reject')}
              </button>
            </div>
          ) : null}
          {companionState === 'approving' ? (
            <div class="omp-settings__row">
              <span class="omp-settings__text omp-settings__text--pending">
                {props.translate('settings.pairing.waiting')}
              </span>
            </div>
          ) : null}
          {companionState === 'approved' ? (
            <div class="omp-settings__row">
              <span class="omp-settings__text omp-settings__text--ok">
                {props.translate('settings.pairing.companion.approved')}
              </span>
            </div>
          ) : null}
          {companionState === 'rejected' || companionError !== null ? (
            <div class="omp-settings__row">
              <span class="omp-settings__text omp-settings__text--error">
                {companionError !== null
                  ? props.translate('settings.pairing.companion.rejected') +
                    ' ' +
                    companionError
                  : props.translate('settings.pairing.companion.rejected')}
              </span>
            </div>
          ) : null}
          {logoutBusy ? (
            <div class="omp-settings__row">
              <span class="omp-settings__text omp-settings__text--pending">
                {props.translate('settings.account.syncing')}
              </span>
            </div>
          ) : null}
          {/* Unpushed remainder (inline, no modal - TV d-pad friendly): the
              number is a separate element, translate() has no interpolation.
              CodeRabbit PR #69 round 7: the blocked-delete outcome must NOT
              promise retention or recommend export — separate warning. */}
          {logoutOutcome !== null && logoutOutcome.state === 'unpushed' ? (
            <div class="omp-settings__row">
              <span class="omp-settings__text">
                {logoutOutcome.exportAvailable === false
                  ? props.translate('settings.account.unpushedWarningNoExport')
                  : props.translate('settings.account.unpushedWarning')}
              </span>
              {logoutOutcome.count !== undefined ? (
                <span class="omp-settings__text">{String(logoutOutcome.count)}</span>
              ) : null}
              {/* Greptile PR #69 round 5: after a blocked/failed database
                  delete no store is retained, so exportBackup() can only
                  reject — explain instead of offering a dead button. */}
              {logoutOutcome.exportAvailable === false ? (
                <span class="omp-settings__text omp-settings__text--error">
                  {props.translate('settings.account.exportUnavailable')}
                </span>
              ) : (
                <button
                  ref={exportRef}
                  type="button"
                  class="omp-settings__button"
                  disabled={exportBusy}
                  onClick={exportAndFinish}
                >
                  {props.translate('settings.account.exportBackup')}
                </button>
              )}
              <button
                ref={withoutExportRef}
                type="button"
                class="omp-settings__button"
                disabled={exportBusy}
                onClick={finishLogout}
              >
                {props.translate('settings.account.logoutWithoutExport')}
              </button>
            </div>
          ) : null}
          {exportedShown ? (
            <div class="omp-settings__row">
              <span class="omp-settings__text">
                {props.translate('settings.account.exported')}
              </span>
            </div>
          ) : null}
          {/* tv/mobile overlay: read-only backup view; close proceeds logout.
              Dialog semantics + DOM focus (CodeRabbit PR #69 round 6): named
              modal dialog; DOM focus moves to Close on open (engage() only
              sets the d-pad ring) and native Tab focus is contained while it
              is open — the d-pad lock and explicit remote scrolling stay. */}
          {exportState !== null ? (
            <div
              class="omp-settings__overlay"
              ref={overlayRef}
              role="dialog"
              aria-modal="true"
              aria-label={props.translate('settings.account.exportDialog')}
            >
              <span class="omp-settings__text">
                {exportState.summary !== null
                  ? props.translate('settings.account.exportSummary')
                  : props.translate('settings.account.exported')}
              </span>
              {exportState.summary !== null ? (
                <p class="omp-settings__text">{exportState.summary}</p>
              ) : (
                <pre ref={preRef}>{exportState.text}</pre>
              )}
              <button
                ref={exportCloseRef}
                type="button"
                class="omp-settings__button"
                onClick={closeExportOverlay}
              >
                {props.translate('settings.account.exportClose')}
              </button>
            </div>
          ) : null}
        </div>
        <div class="omp-settings__section">
          <h2 class="omp-settings__label">
            {props.translate('settings.language')}
          </h2>
          <div
            class="omp-settings__options"
            role="group"
            aria-label={props.translate('settings.language')}
          >
            {LANGUAGES.map((lang) => {
              const isCurrent = lang === props.language;
              return (
                <button
                  type="button"
                  key={lang}
                  class={
                    isCurrent
                      ? 'omp-settings__option omp-settings__option--active'
                      : 'omp-settings__option'
                  }
                  aria-pressed={isCurrent}
                  onClick={() => {
                    props.settings.set({ language: lang });
                  }}
                >
                  {props.translate('settings.language.' + lang)}
                </button>
              );
            })}
          </div>
        </div>
        {/* Backend section: base URL for /v1 calls (spec Task 8). Applied after restart. */}
        <div class="omp-settings__section">
          <h2 class="omp-settings__label">
            {props.translate('settings.server')}
          </h2>
          <div class="omp-field">
            <label>{props.translate('settings.server.url')}</label>
            <input
              ref={serverUrlRef}
              type="text"
              value={backendUrl}
              onInput={(e) => {
                setBackendUrl((e.target as HTMLInputElement).value);
              }}
            />
            <p class="omp-hint">{props.translate('settings.server.hint')}</p>
          </div>
          <button
            ref={saveRef}
            type="button"
            class="omp-settings__button"
            disabled={saveBusy}
            onClick={saveBackendUrl}
          >
            {props.translate('settings.server.save')}
          </button>
          {saveStatus !== null && (
            <div
              class={
                'omp-feedback ' +
                (saveStatus === 'ok' ? 'omp-feedback--ok' : 'omp-feedback--invalid')
              }
            >
              {saveStatus === 'ok'
                ? props.translate('settings.server.saved')
                : props.translate('settings.server.invalid')}
            </div>
          )}
        </div>
        {SETTINGS_MODULES.map((module) => (
          <div class="omp-settings__section" key={module.id}>
            <h2 class="omp-settings__label">
              {props.translate(module.titleKey)}
            </h2>
            {module.id === 'tmdb' ? (
              <TmdbSettingsSection
                settings={props.settings}
                translate={props.translate}
              />
            ) : module.id === 'torrserver' ? (
              <TorrServerSection
                discovery={props.torrserver}
                translate={props.translate}
                registerControls={(collect) => {
                  torrserverControlsRef.current = collect;
                }}
              />
            ) : null}
          </div>
        ))}
      </div>
    </section>
  );
}