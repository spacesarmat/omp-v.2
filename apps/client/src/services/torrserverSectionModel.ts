// TorrServer settings section model (ADR-033 discovery settings slice, plan
// task 4). Pure display logic for the section: URL validation, row building,
// i18n key mapping. The component (TorrServerSection.tsx) stays thin.
//
// Chromium 53 baseline: no optional chaining, no nullish coalescing, no
// spread (repo rule).

import { isLoopbackHost, parseBaseUrl } from '@omp/torrserver';
import type { TorrServerSource } from '@omp/torrserver';

export interface SectionRow {
  sourceId: string;
  title: string;
  subtitle: string;
  kindLabelKey: string;
  loopback: boolean;
}

export function isValidSourceUrl(value: string): boolean {
  try {
    parseBaseUrl(value);
    return true;
  } catch (error) {
    void error;
    return false;
  }
}

export function kindLabelKey(discovery: TorrServerSource['discovery']): string {
  return 'settings.torrserver.kind.' + discovery;
}

function hostOf(baseUrl: string): string {
  try {
    return parseBaseUrl(baseUrl).hostname;
  } catch (error) {
    void error;
    return '';
  }
}

export function buildRows(sources: readonly TorrServerSource[]): SectionRow[] {
  const rows: SectionRow[] = [];
  for (const source of sources) {
    const version = source.version === undefined ? '' : ' · ' + source.version;
    rows.push({
      sourceId: source.sourceId,
      title: source.instanceName,
      subtitle: source.baseUrl + version,
      kindLabelKey: kindLabelKey(source.discovery),
      loopback: isLoopbackHost(hostOf(source.baseUrl)),
    });
  }
  return rows;
}