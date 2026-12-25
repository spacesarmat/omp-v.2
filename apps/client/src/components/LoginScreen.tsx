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
  const [step, setStep] = useState<'email' | 'code'>('email');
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
  // DOM refs for the form focus scope (data-tv-focus ring on TV).
  const serverUrlRef = useRef<HTMLInputElement | null>(null);
  const saveRef = useRef<HTMLButtonElement | null>(null);
  const emailRef = useRef<HTMLInputElement | null>(null);
  const sendCodeRef = useRef<HTMLButtonElement | null>(null);
  const codeRef = useRef<HTMLInputElement | null>(null);
  const verifyRef = useRef<HTMLButtonElement | null>(null);
  const backRef = useRef<HTMLButtonElement | null>(null);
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
    push(serverUrlRef.current);
    push(saveRef.current);
    if (step === 'email') {
      push(emailRef.current);
      push(sendCodeRef.current);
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
        </>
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
