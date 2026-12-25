// TorrServer discovery section (ADR-033 discovery settings slice, plan
// task 4): lists discovered/manual instances, manual URL add, remove and the
// non-loopback trust warning. Thin render layer over torrserverSectionModel;
// all strings via translate keys (ru/en parity: i18n.test).
//
// Chromium 53 baseline: no optional chaining, no nullish coalescing (repo
// rule).

import { useEffect, useRef, useState } from 'preact/hooks';
import type { Translate } from '../i18n/i18n';
import type { TorrServerDiscovery } from '../services/torrserverDiscovery';
import { buildRows, isValidSourceUrl, type SectionRow } from '../services/torrserverSectionModel';

export interface TorrServerSectionProps {
  discovery: TorrServerDiscovery;
  translate: Translate;
  onError?: (e: Error) => void;
  /**
   * Form-focus registration (review MAJOR-2): SettingsScreen folds the
   * collector into its d-pad scope so the TV remote can reach the section's
   * controls (Greptile P1 precedent). The collector resolves live DOM at
   * key time - no stored element references (form-focus design).
   */
  registerControls?: (collect: () => HTMLElement[]) => void;
}

export function TorrServerSection(props: TorrServerSectionProps) {
  const [rows, setRows] = useState<SectionRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [manualUrl, setManualUrl] = useState('');
  const [invalid, setInvalid] = useState(false);
  const [failed, setFailed] = useState(false);
  // CodeRabbit PR #79: the slice promises an EXPLICITLY selected source
  // persisted for future playback; rows previously offered only Remove, so
  // a fresh user could populate the list but never set the active source.
  // Selection stays user-initiated via discovery.select(); the active id is
  // read from discovery.getActive() and shown as an indicator.
  const [activeId, setActiveId] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);

  function fail(error: unknown): void {
    // Review MINOR-3: unexpected faults must be visible, including
    // non-Error rejections.
    setFailed(true);
    if (props.onError !== undefined) {
      props.onError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  function readActive(): void {
    props.discovery
      .getActive()
      .then((source) => {
        setActiveId(source === undefined ? null : source.sourceId);
      })
      .catch(fail);
  }

  function refresh(): void {
    setBusy(true);
    props.discovery
      .refresh()
      .then((sources) => {
        setRows(buildRows(sources));
        setFailed(false);
      })
      .catch(fail)
      .then(() => {
        setBusy(false);
      });
  }

  // Initial load on mount (best-effort; failures surface in-section).
  useEffect(() => {
    refresh();
    readActive();
  }, []);

  // Form-focus registration (MAJOR-2): collect the section's live controls
  // (enabled only - disabled buttons would be dead stops in the d-pad ring).
  useEffect(() => {
    if (props.registerControls === undefined) return;
    props.registerControls(() => {
      const root = rootRef.current;
      if (root === null) return [];
      const found = root.querySelectorAll('input, button');
      const out: HTMLElement[] = [];
      for (let i = 0; i < found.length; i += 1) {
        const el = found[i];
        if (el === undefined) continue;
        if ((el as HTMLButtonElement).disabled === true) continue;
        out.push(el as HTMLElement);
      }
      return out;
    });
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
        setFailed(false);
        // The removed source may have been the active one (discovery clears
        // the persisted id); refresh the indicator too (CodeRabbit PR #79).
        readActive();
      })
      .catch(fail)
      .then(() => {
        setBusy(false);
      });
  }

  function select(sourceId: string): void {
    // Explicit user-initiated selection (CodeRabbit PR #79): never
    // auto-select discovered or added sources.
    setBusy(true);
    props.discovery
      .select(sourceId)
      .then(() => {
        setActiveId(sourceId);
        setFailed(false);
      })
      .catch(fail)
      .then(() => {
        setBusy(false);
      });
  }

  function remove(sourceId: string): void {
    // Review MINOR-2: busy around remove like the other actions - the
    // Remove buttons stay disabled while remove+refresh run, so a parallel
    // Refresh cannot interleave a stale list.
    setBusy(true);
    props.discovery
      .remove(sourceId)
      .then(() => {
        return props.discovery.refresh();
      })
      .then((sources) => {
        setRows(buildRows(sources));
        setFailed(false);
      })
      .catch(fail)
      .then(() => {
        setBusy(false);
      });
  }

  const hasRemote = rows.some((row) => !row.loopback);

  return (
    <div class="omp-settings__section omp-torrserver" ref={rootRef}>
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
              class="omp-settings__button omp-torrserver__select"
              // Greptile PR #79 (round 4): the ACTIVE row's Select stays in the
              // focus list (enabled) so the d-pad ring and FormFocusModel's
              // index do not shift onto Remove when the list changes; the
              // click guard makes re-selecting the active source a no-op.
              disabled={busy}
              onClick={() => {
                if (row.sourceId === activeId) {
                  return;
                }
                select(row.sourceId);
              }}
            >
              {row.sourceId === activeId
                ? props.translate('settings.torrserver.active')
                : props.translate('settings.torrserver.select')}
            </button>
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
      {failed && (
        <div class="omp-feedback omp-feedback--invalid">
          {props.translate('settings.torrserver.error')}
        </div>
      )}
    </div>
  );
}