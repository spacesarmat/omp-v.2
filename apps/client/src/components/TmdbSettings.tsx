// TMDB settings section (mechanics TZ 2.3, owner decision 2026-12-10:
// every connectable module with settings gets its own place in Settings;
// this is the TMDB one, rendered from the settings/modules.ts registry).
//
// The key field writes through to the settings store on every change
// (persisted device-local, ADR-016); «Проверить» probes the key with
// GET /configuration and shows idle/checking/ok/fail. The store is read
// per render for the language; the key state lives here so typing does
// not depend on store notifications.

import { useRef, useState } from 'preact/hooks';
import type { SettingsStore } from '../settings/settings';
import type { Translate } from '../i18n/i18n';
import { createTmdbClient } from '../tmdb/client';

export interface TmdbSettingsProps {
  settings: SettingsStore;
  translate: Translate;
}

type CheckStatus = 'idle' | 'checking' | 'ok' | 'fail';

export function TmdbSettingsSection(props: TmdbSettingsProps) {
  const [key, setKey] = useState(() => props.settings.get().tmdbApiKey);
  const [status, setStatus] = useState<CheckStatus>('idle');
  // Monotonic request counter. Every check claims the current value, and
  // every input change or new check invalidates it, so a slow response for
  // an older key can never overwrite a newer verdict (CodeRabbit finding,
  // PR #18).
  const requestSeq = useRef(0);

  function onCheck() {
    requestSeq.current += 1;
    const seq = requestSeq.current;
    setStatus('checking');
    const client = createTmdbClient({
      getApiKey: () => key,
      language: () => props.settings.get().language,
    });
    client.checkKey().then((ok) => {
      if (seq !== requestSeq.current) {
        return;
      }
      setStatus(ok ? 'ok' : 'fail');
    });
  }

  let statusNode = null;
  if (status === 'checking') {
    statusNode = (
      <span class="omp-settings__status">
        {props.translate('settings.tmdb.checking')}
      </span>
    );
  } else if (status === 'ok') {
    statusNode = (
      <span class="omp-settings__status omp-settings__status--ok">
        {props.translate('settings.tmdb.ok')}
      </span>
    );
  } else if (status === 'fail') {
    statusNode = (
      <span class="omp-settings__status omp-settings__status--fail">
        {props.translate('settings.tmdb.fail')}
      </span>
    );
  }

  return (
    <div class="omp-settings__module">
      <p class="omp-settings__hint">{props.translate('settings.tmdb.hint')}</p>
      <label class="omp-settings__field">
        <span class="omp-settings__field-label">
          {props.translate('settings.tmdb.key')}
        </span>
        <input
          class="omp-settings__input"
          type="text"
          value={key}
          autoComplete="off"
          spellcheck={false}
          onInput={(event) => {
            const next = (event.target as HTMLInputElement).value;
            setKey(next);
            props.settings.set({ tmdbApiKey: next });
            // Any in-flight check now describes a key the user has
            // replaced; invalidate its verdict (CodeRabbit finding,
            // PR #18).
            requestSeq.current += 1;
            setStatus('idle');
          }}
        />
      </label>
      <div class="omp-settings__actions">
        <button type="button" class="omp-settings__option" onClick={onCheck}>
          {props.translate('settings.tmdb.check')}
        </button>
        {statusNode}
      </div>
    </div>
  );
}