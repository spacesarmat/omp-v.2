// Login screen (app-wiring spec Task 7). Two-step passwordless email login:
// request code -> enter code -> session. Also exposes the backend-URL editor
// before login so a fresh installation can point at a non-origin API
// (Greptile P1). TV remote users can reach every control via the d-pad
// through the form focus scope (Greptile P1). No DOM test libraries (owner
// rule: app shell plan), verification is typecheck + build + manual matrix.
//
// Chromium 53 baseline: no optional chaining, no nullish coalescing, no
// object spread, no async/await; Promise .then chains.

import { useState, useEffect, useRef } from 'preact/hooks';
import type { Translate } from '../i18n/i18n';
import { AuthError } from '../auth/authClient';
import type { AuthErrorCode } from '../auth/authClient';
import type { BackendServices } from '../services/backend';
import { createFormFocusModel } from '../navigation/form-focus';
import type { PlatformAdapter } from '../platform/platform';
import { createQrMatrix } from '../qr';
import { APP_VERSION } from '../version';
// Owner brand asset (same source of truth as the splash logo; colors are
// baked literals, safe as <img> per the splash owner decision).
import logoUrl from '../assets/logo.svg';

const LOGO_SVG_URL: string = logoUrl;

const AUTH_ERROR_CODES: AuthErrorCode[] = [
  'invalid_email',
  'invalid_code',
  'code_expired',
  'rate_limited',
];

export interface LoginScreenProps {
  services: BackendServices;
  translate: Translate;
  onLoggedIn: () => void;
  adapter: PlatformAdapter;
}

export function LoginScreen(props: LoginScreenProps) {
  const [step, setStep] = useState<'email' | 'code' | 'qr'>('email');
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const [retryAfter, setRetryAfter] = useState<number | null>(null);
  const [backendUrl, setBackendUrl] = useState(
    props.services.config.get().baseUrl,
  );
  const [saveStatus, setSaveStatus] = useState<'ok' | 'invalid' | null>(null);
  const [saveBusy, setSaveBusy] = useState(false);
  // QR pairing login (owner request 2026-12-25: «синхронизация ТВ с
  // телефонами по QR коду»): the TV starts an ADR-021 pairing, shows the
  // QR + userCode; the approving phone binds THIS TV to its account and
  // the approved poll delivers a DEVICE token (ADR-031 authority) which
  // acts as the TV session for userdata/sync.
  const [qrPayload, setQrPayload] = useState<string | null>(null);
  const [qrUserCode, setQrUserCode] = useState('');
  const [qrState, setQrState] = useState<
    'starting' | 'waiting' | 'error' | 'expired'
  >('starting');
  const qrRunRef = useRef<{ pairingId: string; pollSecret: string } | null>(
    null,
  );
  const qrCancelFlagRef = useRef(false);
  const qrRunTokenRef = useRef<{ cancelled: boolean } | null>(null);
  const qrCancelRef = useRef<HTMLButtonElement | null>(null);
  // DOM refs for the form focus scope (data-tv-focus ring on TV).
  const serverUrlRef = useRef<HTMLInputElement | null>(null);
  const saveRef = useRef<HTMLButtonElement | null>(null);
  const emailRef = useRef<HTMLInputElement | null>(null);
  const sendCodeRef = useRef<HTMLButtonElement | null>(null);
  const codeRef = useRef<HTMLInputElement | null>(null);
  const verifyRef = useRef<HTMLButtonElement | null>(null);
  const backRef = useRef<HTMLButtonElement | null>(null);
  const qrButtonRef = useRef<HTMLButtonElement | null>(null);
  // The control query is registered via setQuery() below (it depends on the
  // per-render `step`), so the model starts with an empty query — the same
  // pattern App.tsx uses for the shared Shell form-focus model.
  const [formFocus] = useState(() => createFormFocusModel(() => []));

  function formControls(): HTMLElement[] {
    // The focusable controls in DOM order, conditioned on the login step.
    const out: HTMLElement[] = [];
    const push = (el: HTMLElement | null) => {
      if (el !== null && el !== undefined) {
        out.push(el);
      }
    };
    if (step === 'qr') {
      push(qrCancelRef.current);
      return out;
    }
    push(serverUrlRef.current);
    push(saveRef.current);
    if (step === 'email') {
      push(emailRef.current);
      push(sendCodeRef.current);
      push(qrButtonRef.current);
    } else {
      push(codeRef.current);
      push(verifyRef.current);
      push(backRef.current);
    }
    return out;
  }

  useEffect(() => {
    // Re-engage the form scope when the screen mounts with an existing
    // session (returning user) so the d-pad is immediately usable.
    if (formFocus.engaged() && formControls().length === 0) {
      formFocus.reset();
    }
    // Keep the focus query fresh across login steps: formControls closes over
    // `step`, so it must be re-registered whenever the step changes. Without
    // this the d-pad scope keeps the first render's email-step controls —
    // their refs are null once the code step mounts — so the code, verify and
    // back buttons become unreachable with a TV remote (stale-closure fix;
    // mirrors SettingsScreen, which registers its controls via setQuery too).
    formFocus.setQuery(formControls);
  }, [step, formFocus]);

  // TV d-pad handling on the login screen (Shell is not mounted while
  // logged out, so the screen owns the window listener here).
  useEffect(() => {
    if (props.adapter.input !== 'd-pad') {
      return undefined;
    }
    function onKey(event: KeyboardEvent): void {
      if (formFocus.handleKey(event.key)) {
        event.preventDefault();
      }
    }
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [props.adapter, formFocus]);

  function setInput(value: string, setter: (value: string) => void): void {
    setter(value);
  }

  function showError(error: unknown): void {
    if (
      error instanceof AuthError &&
      AUTH_ERROR_CODES.indexOf(error.code) !== -1
    ) {
      setErrorKey('auth.error.' + error.code);
      if (error.code === 'rate_limited' && error.retryAfterSeconds !== undefined) {
        setRetryAfter(error.retryAfterSeconds);
      } else {
        setRetryAfter(null);
      }
    } else {
      setErrorKey('auth.error.generic');
      setRetryAfter(null);
    }
  }

  function saveBackendUrl(): void {
    setSaveBusy(true);
    setSaveStatus(null);
    const ok = props.services.config.setBaseUrl(backendUrl);
    setSaveBusy(false);
    setSaveStatus(ok ? 'ok' : 'invalid');
  }

  // QR pairing login (owner request 2026-12-25): the TV starts an ADR-021
  // pairing and polls; the approving phone binds THIS TV to its account.
  // The approved poll delivers a DEVICE token (ADR-031 authority), which
  // acts as the TV session for userdata/sync. Run-token + cancel-flag
  // mirror SettingsScreen's rebind flow (Greptile PR #75 lessons).
  function handleQrLogin(): void {
    // Switch to the QR step IMMEDIATELY: the pairing start is a network
    // round-trip, and the user must see «Готовим QR…» right away (the
    // step template renders the starting state while qrPayload is null).
    setStep('qr');
    setQrState('starting');
    setErrorKey(null);
    // A fresh attempt starts with a cleared cancel flag. The old code reset
    // the flag inside the start callback, which undid a cancel issued while
    // pairing.start was still pending (Greptile PR #79).
    qrCancelFlagRef.current = false;
    const runToken: { cancelled: boolean } = { cancelled: false };
    qrRunTokenRef.current = runToken;
    props.services.pairing
      .start({
        deviceName: 'OMP tv',
        platform: 'tv',
        appVersion: APP_VERSION,
      })
      .then(function (res): void | Promise<void> {
        if (runToken.cancelled) {
          return;
        }
        qrRunRef.current = { pairingId: res.pairingId, pollSecret: res.pollSecret };
        setQrPayload(res.qrPayload);
        setQrUserCode(res.userCode);
        setQrState('waiting');
        return props.services.pairing
          .pollLoop(res.pairingId, res.pollSecret, {
            intervalMs: 1500,
            timeoutMs: 300000,
            isCancelled: function (): boolean {
              return (
                qrCancelFlagRef.current ||
                qrRunTokenRef.current !== runToken
              );
            },
          })
          .then(function (loop): void {
            if (runToken.cancelled || qrRunTokenRef.current !== runToken) {
              return;
            }
            if (loop.outcome === 'approved') {
              // CodeRabbit PR #79 (post-merge): an approved response MUST
              // carry the server-assigned deviceId (approve creates the
              // device row and poll joins dt.device_id, so the current
              // backend always returns it). An empty deviceId means a
              // contract violation (older/misconfigured backend): signing
              // in would create a device session that CANNOT self-revoke at
              // sign-out (POST /v1/auth/logout rejects device tokens and
              // device_tokens have no TTL), so refuse the login and surface
              // the error instead of pairing into an unrevocable session.
              if (loop.deviceId === '') {
                setQrState('error');
                return;
              }
              // The device token acts as the TV session (ADR-031
              // authority): userdata + sync run under it. tokenKind marks
              // it so the startup path skips session-only registration
              // (POST /v1/devices/register rejects device tokens with 403
              // - Greptile PR #79); the device row itself was created by
              // approve, so nothing else is owed.
              // CodeRabbit PR #79 (architecture): adopt the server-assigned
              // device id - sync runs under the SAME approved identity, and
              // sign-out self-revokes it (DELETE /v1/devices/{deviceId}).
              props.services.deviceId.set(loop.deviceId);
              props.services.session.set({
                token: loop.token,
                accountId: loop.accountId,
                tokenKind: 'device',
                deviceId: loop.deviceId,
              });
              // Device-token registration is a clean no-op (the device row
              // already exists), so awaiting it before onLoggedIn keeps the
              // QR path consistent with the email path without delaying
              // login in practice.
              props.services.ensureDeviceRegistered().then(function (): void {
                props.onLoggedIn();
              });
              return;
            }
            if (loop.outcome === 'expired') {
              setQrState('expired');
              return;
            }
            setQrState('error');
          })
          .catch(function (): void {
            if (runToken.cancelled || qrRunTokenRef.current !== runToken) {
              return;
            }
            setQrState('error');
          });
      })
      .catch(function (): void {
        if (runToken.cancelled) {
          return;
        }
        setQrState('error');
      });
  }

  function handleQrCancel(): void {
    qrCancelFlagRef.current = true;
    // Cancel the run token too: a pending pairing.start must not resume into
    // pollLoop after this cancel (Greptile PR #79 - a cancelled QR login
    // could still authenticate). Nulling the token also trips the pollLoop
    // isCancelled guard (qrRunTokenRef.current !== runToken).
    const token = qrRunTokenRef.current;
    if (token !== null) {
      token.cancelled = true;
    }
    qrRunTokenRef.current = null;
    const run = qrRunRef.current;
    if (run !== null) {
      props.services.pairing
        .cancel(run.pairingId, run.pollSecret)
        .catch(function (): void {
          void 0;
        });
    }
    qrRunRef.current = null;
    setQrPayload(null);
    setStep('email');
  }

  // Unmount: invalidate the QR run (a stale poll must not act after the
  // screen is gone — SettingsScreen rebind lesson, Greptile PR #75).
  useEffect(() => {
    return function (): void {
      if (qrRunTokenRef.current !== null) {
        qrRunTokenRef.current.cancelled = true;
      }
      qrCancelFlagRef.current = true;
    };
  }, []);


  function requestCode(): void {
    setBusy(true);
    setErrorKey(null);
    setRetryAfter(null);
    props.services.auth
      .requestEmailCode(email)
      .then(() => {
        setStep('code');
        setBusy(false);
      })
      .catch((error) => {
        showError(error);
        setBusy(false);
      });
  }

  function verifyCode(): void {
    setBusy(true);
    setErrorKey(null);
    props.services.login(email, code).then(
      () => {
        props.onLoggedIn();
        setBusy(false);
      },
      (error) => {
        showError(error);
        setBusy(false);
      },
    );
  }

  return (
    <section class="omp-screen omp-login omp-tv-focus-scope">
      <div class="omp-login__card">
        <div class="omp-login__brand" aria-hidden="true">
          <img class="omp-login__brand-logo" src={LOGO_SVG_URL} alt="" />
          <span class="omp-login__brand-name">OMP</span>
        </div>
        <h1 class="omp-screen__title">{props.translate('login.title')}</h1>
        <div class="omp-field">
          <label>{props.translate('settings.server.url')}</label>
          <input
            ref={serverUrlRef}
            type="text"
            value={backendUrl}
            onInput={(e) => {
              setInput((e.target as HTMLInputElement).value, setBackendUrl);
            }}
          />
          <p class="omp-hint">{props.translate('settings.server.hint')}</p>
        </div>
        <button
          ref={saveRef}
          type="button"
          class="omp-login__button"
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
      {step === 'email' ? (
        <>
          <div class="omp-field">
            <label>{props.translate('login.email')}</label>
            <input
              ref={emailRef}
              type="email"
              value={email}
              onInput={(e) => {
                setInput((e.target as HTMLInputElement).value, setEmail);
              }}
            />
          </div>
          <button
            ref={sendCodeRef}
            type="button"
            class="omp-login__button omp-login__button--primary"
            disabled={busy}
            onClick={requestCode}
          >
            {props.translate('login.sendCode')}
          </button>
          <button
            ref={qrButtonRef}
            type="button"
            class="omp-login__button"
            disabled={busy}
            onClick={handleQrLogin}
          >
            {props.translate('login.qr')}
          </button>
        </>
      ) : step === 'qr' ? (
        <div class="omp-login__qr">
          {qrPayload !== null ? (
            <table class="omp-pairing__qr omp-login__qr-matrix">
              {(() => {
                const qr = createQrMatrix(qrPayload);
                const rows = [];
                for (let r = 0; r < qr.size; r += 1) {
                  const cells = [];
                  for (let c = 0; c < qr.size; c += 1) {
                    cells.push(
                      <td
                        class={
                          qr.get(r, c)
                            ? 'omp-pairing__qr-dark'
                            : 'omp-pairing__qr-light'
                        }
                      />,
                    );
                  }
                  rows.push(<tr>{cells}</tr>);
                }
                return rows;
              })()}
            </table>
          ) : null}
          {qrPayload !== null ? (
            <>
              <p class="omp-login__qr-code">{qrUserCode}</p>
              <p class="omp-login__qr-hint">{props.translate('login.qr.hint')}</p>
            </>
          ) : null}
          {/* Status shows in EVERY state — the old template rendered only
              «Готовим QR…» while qrPayload was null, hiding start errors
              forever (live finding on the device). */}
          {qrState === 'starting' ? (
            <p class="omp-login__qr-status">{props.translate('login.qr.starting')}</p>
          ) : null}
          {qrState === 'waiting' ? (
            <p class="omp-login__qr-status">{props.translate('login.qr.waiting')}</p>
          ) : null}
          {qrState === 'expired' ? (
            <p class="omp-login__qr-status omp-login__qr-status--error">
              {props.translate('login.qr.expired')}
            </p>
          ) : null}
          {qrState === 'error' ? (
            <p class="omp-login__qr-status omp-login__qr-status--error">
              {props.translate('login.qr.error')}
            </p>
          ) : null}
          <button
            ref={qrCancelRef}
            type="button"
            class="omp-login__button"
            onClick={handleQrCancel}
          >
            {props.translate('settings.pairing.cancel')}
          </button>
        </div>
      ) : (
        <>
          <div class="omp-field">
            <label>{props.translate('login.code')}</label>
            <input
              ref={codeRef}
              type="text"
              value={code}
              onInput={(e) => {
                setInput((e.target as HTMLInputElement).value, setCode);
              }}
            />
          </div>
          <button
            ref={verifyRef}
            type="button"
            class="omp-login__button omp-login__button--primary"
            disabled={busy}
            onClick={verifyCode}
          >
            {props.translate('login.verify')}
          </button>
          <button
            ref={backRef}
            type="button"
            class="omp-login__button"
            onClick={() => setStep('email')}
          >
            {props.translate('login.back')}
          </button>
        </>
      )}
      {errorKey !== null && (
        <div class="omp-error">
          {props.translate(errorKey)}
          {retryAfter !== null && retryAfter > 0 && (
            <span>
              {props.translate('auth.error.retry_in')} {retryAfter}
              {props.translate('auth.error.seconds')}
            </span>
          )}
        </div>
      )}
      </div>
    </section>
  );
}
