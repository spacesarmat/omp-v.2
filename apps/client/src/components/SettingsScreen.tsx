// Settings screen (app shell plan Task 6, decision 6). First real screen:
// language selection (ru/en). Selecting a language writes through the
// settings store; App recreates the translator on the settings subscription
// and every label re-renders immediately (acceptance criterion 4).
//
// Storage: the store persists to localStorage under omp.settings.v1
// (settings.ts); corrupt/unavailable storage degrades to memory-only
// without breaking the UI (settings.test.ts).

import { useState, useEffect, useRef } from 'preact/hooks';
import type { Language, SettingsStore } from '../settings/settings';
import { SETTINGS_MODULES } from '../settings/modules';
import type { Translate } from '../i18n/i18n';
import type { BackendServices } from '../services/backend';
import type { UserDataSyncServices } from '../services/userDataSync';
import type { Platform } from '../platform/platform';
import type { FormFocusModel } from '../navigation/form-focus';
import { TmdbSettingsSection } from './TmdbSettings';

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
  // Host platform (desktop vs tv/mobile export path): threaded now, used
  // by Task 13.
  platform: Platform;
  onLoggedOut: () => void;
  formFocus: FormFocusModel;
}

export function SettingsScreen(props: SettingsScreenProps) {
  const backendConfig = props.services.config;
  const [backendUrl, setBackendUrl] = useState(backendConfig.get().baseUrl);
  const [saveStatus, setSaveStatus] = useState<'ok' | 'invalid' | null>(null);
  const [saveBusy, setSaveBusy] = useState(false);
  const [regStatus, setRegStatus] = useState<'idle' | 'pending' | 'ok' | 'error'>('idle');
  // DOM refs for the form focus scope (data-tv-focus ring on TV).
  const logoutRef = useRef<HTMLButtonElement | null>(null);
  const serverUrlRef = useRef<HTMLInputElement | null>(null);
  const saveRef = useRef<HTMLButtonElement | null>(null);

  function formControls(): HTMLElement[] {
    const out: HTMLElement[] = [];
    const push = (el: HTMLElement | null) => {
      if (el !== null && el !== undefined) {
        out.push(el);
      }
    };
    push(logoutRef.current);
    push(serverUrlRef.current);
    push(saveRef.current);
    return out;
  }

  useEffect(() => {
    // Register this screen's controls with the shared form focus model so
    // Shell's d-pad handler can route to them (Greptile P1).
    props.formFocus.setQuery(formControls);
  }, [props.formFocus]);

  useEffect(() => {
    // Reflect registration state so pending/failure is visible (Greptile P2).
    const unsubscribe = props.services.subscribeRegistration((error) => {
      if (props.services.registrationPending()) {
        setRegStatus('pending');
      } else if (error !== null) {
        setRegStatus('error');
      } else {
        setRegStatus('ok');
      }
    });
    // Initialize from current state.
    if (props.services.registrationPending()) {
      setRegStatus('pending');
    } else if (props.services.getRegistrationError() !== null) {
      setRegStatus('error');
    } else {
      setRegStatus('ok');
    }
    return unsubscribe;
  }, [props.services]);

  function saveBackendUrl(): void {
    setSaveBusy(true);
    setSaveStatus(null);
    const ok = backendConfig.setBaseUrl(backendUrl);
    setSaveBusy(false);
    setSaveStatus(ok ? 'ok' : 'invalid');
  }

  function handleLogout(): void {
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
                regStatus === 'error'
                  ? 'omp-settings__text omp-settings__text--error'
                  : regStatus === 'pending'
                    ? 'omp-settings__text omp-settings__text--pending'
                    : 'omp-settings__text'
              }
            >
              {regStatus === 'pending'
                ? props.translate('settings.account.devicePending')
                : regStatus === 'error'
                  ? props.translate('settings.account.deviceError')
                  : props.translate('settings.account.deviceOk')}
            </span>
            <button
              ref={logoutRef}
              type="button"
              class="omp-settings__button"
              onClick={handleLogout}
            >
              {props.translate('settings.account.logout')}
            </button>
          </div>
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
            ) : null}
          </div>
        ))}
      </div>
    </section>
  );
}