// Settings screen (app shell plan Task 6, decision 6). First real screen:
// language selection (ru/en). Selecting a language writes through the
// settings store; App recreates the translator on the settings subscription
// and every label re-renders immediately (acceptance criterion 4).
//
// Storage: the store persists to localStorage under omp.settings.v1
// (settings.ts); corrupt/unavailable storage degrades to memory-only
// without breaking the UI (settings.test.ts).

import type { Language, SettingsStore } from '../settings/settings';
import type { Translate } from '../i18n/i18n';

// Language options (ru/en). Exported: Shell's d-pad key handling cycles
// these on the Settings screen (CodeRabbit finding, PR #14), so the list
// stays a single source of truth.
export const LANGUAGES: Language[] = ['ru', 'en'];

export interface SettingsScreenProps {
  settings: SettingsStore;
  language: Language;
  translate: Translate;
}

export function SettingsScreen(props: SettingsScreenProps) {
  return (
    <section class="omp-screen">
      <h1 class="omp-screen__title">
        {props.translate('nav.settings')}
      </h1>
      <div class="omp-settings">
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
    </section>
  );
}