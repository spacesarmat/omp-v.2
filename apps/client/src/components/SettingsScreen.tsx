// Settings screen (app shell plan Task 6, decision 6). First real screen:
// language selection (ru/en). Selecting a language writes through the
// settings store; App recreates the translator on the settings subscription
// and every label re-renders immediately (acceptance criterion 4).
//
// Storage: the store persists to localStorage under omp.settings.v1
// (settings.ts); corrupt/unavailable storage degrades to memory-only
// without breaking the UI (settings.test.ts).

import { useState } from 'preact/hooks';
import type { Language, SettingsStore } from '../settings/settings';
import { SETTINGS_MODULES } from '../settings/modules';
import type { Translate } from '../i18n/i18n';
import type { BackendServices } from '../services/backend';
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
  onLoggedOut: () => void;
}

export function SettingsScreen(props: SettingsScreenProps) {
  const backendConfig = props.services.config;
  const [backendUrl, setBackendUrl] = useState(backendConfig.get().baseUrl);
  const [saveStatus, setSaveStatus] = useState<'ok' | 'invalid' | null>(null);
  const [saveBusy, setSaveBusy] = useState(false);

  function saveBackendUrl(): void {
    setSaveBusy(true);
    setSaveStatus(null);
    const ok = backendConfig.setBaseUrl(backendUrl);
    setSaveBusy(false);
    setSaveStatus(ok ? 'ok' : 'invalid');
  }

  function handleLogout(): void {
    props.services.logout().then(() => {
      props.onLoggedOut();
    });
  }

  return (
    <section class="omp-screen">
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
                props.services.getRegistrationError() !== null
                  ? 'omp-settings__text omp-settings__text--error'
                  : 'omp-settings__text'
              }
            >
              {props.services.getRegistrationError() !== null
                ? props.translate('settings.account.deviceError')
                : props.translate('settings.account.deviceOk')}
            </span>
            <button type="button" class="omp-settings__button" onClick={handleLogout}>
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
              type="text"
              value={backendUrl}
              onInput={(e) => {
                setBackendUrl((e.target as HTMLInputElement).value);
              }}
            />
            <p class="omp-hint">{props.translate('settings.server.hint')}</p>
          </div>
          <button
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