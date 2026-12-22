// Login screen (app-wiring spec Task 7). Two-step passwordless email login:
// request code -> enter code -> session. No DOM test libraries (owner rule:
// app shell plan), verification is typecheck + build + manual matrix.
//
// Chromium 53 baseline: no optional chaining, no nullish coalescing, no
// object spread, no async/await; Promise .then chains.

import { useState } from 'preact/hooks';
import type { Translate } from '../i18n/i18n';
import { AuthError } from '../auth/authClient';
import type { AuthErrorCode } from '../auth/authClient';
import type { BackendServices } from '../services/backend';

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
}

export function LoginScreen(props: LoginScreenProps) {
  const [step, setStep] = useState<'email' | 'code'>('email');
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [errorKey, setErrorKey] = useState<string | null>(null);

  function setInput(value: string, setter: (value: string) => void): void {
    setter(value);
  }

  function showError(error: unknown): void {
    if (
      error instanceof AuthError &&
      AUTH_ERROR_CODES.indexOf(error.code) !== -1
    ) {
      setErrorKey('auth.error.' + error.code);
    } else {
      setErrorKey('auth.error.generic');
    }
  }

  function requestCode(): void {
    setBusy(true);
    setErrorKey(null);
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
    <section class="omp-screen">
      <h1 class="omp-screen__title">{props.translate('login.title')}</h1>
      {step === 'email' ? (
        <>
          <div class="omp-field">
            <label>{props.translate('login.email')}</label>
            <input
              type="email"
              value={email}
              onInput={(e) => {
                setInput((e.target as HTMLInputElement).value, setEmail);
              }}
            />
          </div>
          <button
            type="button"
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
              type="text"
              value={code}
              onInput={(e) => {
                setInput((e.target as HTMLInputElement).value, setCode);
              }}
            />
          </div>
          <button type="button" disabled={busy} onClick={verifyCode}>
            {props.translate('login.verify')}
          </button>
          <button type="button" onClick={() => setStep('email')}>
            {props.translate('login.back')}
          </button>
        </>
      )}
      {errorKey !== null && (
        <div class="omp-error">{props.translate(errorKey)}</div>
      )}
    </section>
  );
}
