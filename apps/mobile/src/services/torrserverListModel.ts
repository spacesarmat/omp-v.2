// TorrServer screen source-list model (plan task 3). Pure row building for
// the mobile TorrServer screen list; mirrors the apps/client precedent
// (services/torrserverSectionModel.ts): title = instanceName, subtitle =
// baseUrl (+ version), i18n KEY strings only - no UI text in the model.
//
// i18n keys produced here (ru/en parity is task 11, apps/mobile/src/i18n):
// - kinds:    torrserver.kind.local | torrserver.kind.lan | torrserver.kind.cloud
// - statuses: torrserver.status.ok | .auth_required | .self_signed |
//             .unreachable | .probing
// A source with no probe entry is reported as 'probing' (the transient
// state before a probe result exists).
// The special «Локальный движок» row (spec §5) is added separately by task
// 15 and is NOT produced here.

import type { TorrServerSource } from '@omp/torrserver';

/** Probe result states the screen can show for one source (spec §2/§7). */
export type TorrServerProbeStatus =
  | 'ok'
  | 'auth_required'
  | 'self_signed'
  | 'unreachable'
  | 'probing';

export interface TorrServerRow {
  sourceId: string;
  title: string;
  subtitle: string;
  kindLabelKey: string;
  statusKey: string;
  isActive: boolean;
  isRemovable: boolean;
}

/** Sort rank: active (0) -> ok (1) -> everything else (2). */
function rank(
  source: TorrServerSource,
  activeId: string | null,
  statuses: Record<string, TorrServerProbeStatus>,
): number {
  if (activeId !== null && source.sourceId === activeId) {
    return 0;
  }
  if (statuses[source.sourceId] === 'ok') {
    return 1;
  }
  return 2;
}

export function buildTorrServerRows(
  sources: TorrServerSource[],
  activeId: string | null,
  statuses: Record<string, TorrServerProbeStatus>,
): TorrServerRow[] {
  // Copy + sort: Array.prototype.sort is stable (ES2019+), so rows of equal
  // rank keep their input order.
  const ordered = [...sources].sort(
    (a, b) => rank(a, activeId, statuses) - rank(b, activeId, statuses),
  );
  const rows: TorrServerRow[] = [];
  for (const source of ordered) {
    const status = statuses[source.sourceId] ?? 'probing';
    const version = source.version === undefined ? '' : ' · ' + source.version;
    rows.push({
      sourceId: source.sourceId,
      title: source.instanceName,
      subtitle: source.baseUrl + version,
      kindLabelKey: 'torrserver.kind.' + source.kind,
      statusKey: 'torrserver.status.' + status,
      isActive: activeId !== null && source.sourceId === activeId,
      // Every device-local TorrServer record is removable through
      // TorrServerSourceStore.remove(); the only non-removable list entry is
      // task 15's special local-engine row, added outside this model.
      isRemovable: true,
    });
  }
  return rows;
}