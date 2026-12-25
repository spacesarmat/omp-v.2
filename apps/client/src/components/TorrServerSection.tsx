// TorrServer discovery section (ADR-033 discovery settings slice, plan
// task 4): lists discovered/manual instances, manual URL add, remove and the
// non-loopback trust warning. Thin render layer over torrserverSectionModel;
// all strings via translate keys (ru/en parity: i18n.test).
//
// Chromium 53 baseline: no optional chaining, no nullish coalescing (repo
// rule).

import { useEffect, useState } from 'preact/hooks';
import type { Translate } from '../i18n/i18n';
import type { TorrServerDiscovery } from '../services/torrserverDiscovery';
import { buildRows, isValidSourceUrl, type SectionRow } from '../services/torrserverSectionModel';

export interface TorrServerSectionProps {
  discovery: TorrServerDiscovery;
  translate: Translate;
  onError?: (e: Error) => void;
}

export function TorrServerSection(props: TorrServerSectionProps) {
  const [rows, setRows] = useState<SectionRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [manualUrl, setManualUrl] = useState('');
  const [invalid, setInvalid] = useState(false);

  function refresh(): void {
    setBusy(true);
    props.discovery
      .refresh()
      .then((sources) => {
        setRows(buildRows(sources));
      })
      .catch((error: unknown) => {
        if (props.onError && error instanceof Error) props.onError(error);
      })
      .then(() => {
        setBusy(false);
      });
  }

  // Initial load on mount (best-effort; failures surface via onError).
  useEffect(() => {
    refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function addManual(): void {
    if (!isValidSourceUrl(manualUrl)) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    setBusy(true);
    props.discovery
      .addManual({ baseUrl: manualUrl })
      .then(() => {
        setManualUrl('');
        return props.discovery.refresh();
      })
      .then((sources) => {
        setRows(buildRows(sources));
      })
      .catch((error: unknown) => {
        if (props.onError && error instanceof Error) props.onError(error);
      })
      .then(() => {
        setBusy(false);
      });
  }

  function remove(sourceId: string): void {
    props.discovery
      .remove(sourceId)
      .then(() => {
        return props.discovery.refresh();
      })
      .then((sources) => {
        setRows(buildRows(sources));
      })
      .catch((error: unknown) => {
        if (props.onError && error instanceof Error) props.onError(error);
      });
  }

  const hasRemote = rows.some((row) => !row.loopback);

  return (
    <div class="omp-settings__section omp-torrserver">
      <ul class="omp-torrserver__list">
        {rows.map((row) => (
          <li class="omp-torrserver__item" key={row.sourceId}>
            <div class="omp-torrserver__info">
              <span class="omp-torrserver__title">{row.title}</span>
              <span class="omp-torrserver__subtitle">{row.subtitle}</span>
              <span class="omp-torrserver__kind">{props.translate(row.kindLabelKey)}</span>
            </div>
            <button
              type="button"
              class="omp-settings__button omp-torrserver__remove"
              disabled={busy}
              onClick={() => {
                remove(row.sourceId);
              }}
            >
              {props.translate('settings.torrserver.remove')}
            </button>
          </li>
        ))}
      </ul>
      {rows.length === 0 && (
        <p class="omp-hint">{props.translate('settings.torrserver.empty')}</p>
      )}
      {hasRemote && (
        <p class="omp-feedback omp-feedback--invalid">{props.translate('settings.torrserver.warning')}</p>
      )}
      <div class="omp-field">
        <label>{props.translate('settings.torrserver.url')}</label>
        <input
          type="text"
          value={manualUrl}
          onInput={(e) => {
            setManualUrl((e.target as HTMLInputElement).value);
          }}
        />
      </div>
      <button
        type="button"
        class="omp-settings__button"
        disabled={busy}
        onClick={refresh}
      >
        {props.translate('settings.torrserver.refresh')}
      </button>
      <button
        type="button"
        class="omp-settings__button"
        disabled={busy}
        onClick={addManual}
      >
        {props.translate('settings.torrserver.add')}
      </button>
      {invalid && (
        <div class="omp-feedback omp-feedback--invalid">
          {props.translate('settings.torrserver.invalid')}
        </div>
      )}
    </div>
  );
}