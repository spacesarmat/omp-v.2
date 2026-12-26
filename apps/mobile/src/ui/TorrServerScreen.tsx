/**
 * TorrServer screen — Penpot board «TorrServer / Mobile» (400,0): single
 * screen (owner option A): search / manual input / account. Task 11: the
 * demo instance rows are replaced by the real source list — rows from
 * buildTorrServerRows (task 3) over MobileDiscovery (task 6) sources, with
 * statuses from probeAll(); Select/Remove/Refresh/Add-manual all go through
 * discovery (ADR-018: selection is explicit, nothing auto-connects). The
 * native mDNS permission denial (task 9 provider no-op) surfaces as a hint.
 * Owner 2026-12-25: TorrServer update check — the latest GitHub release
 * (YouROK/TorrServer) is compared with the connected instance version; when
 * it is newer, an update modal asks the owner to update (once per release,
 * dismissals persisted in AsyncStorage). Spec §7: the update modal stays
 * untouched.
 */
import { useCallback, useEffect, useState } from 'react';
import { Linking, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { colors, fontSize, fontWeight, radius } from './tokens';
import { OmpButton, OmpInput } from './components';
import {
  fetchLatestTorrServerRelease,
  isNewerRelease,
  loadSeenVersion,
  saveSeenVersion,
  type TorrServerRelease,
} from '../data/torrserver-update';
import { DEFAULT_LANGUAGE, createTranslator } from '../i18n/i18n';
import { ensureNsdPermission } from '../platform/nsd';
import type { MobileDiscovery } from '../services/torrserverDiscovery';
import { buildTorrServerRows, type TorrServerRow } from '../services/torrserverListModel';

interface Props {
  onConnected: () => void;
  onRequireAuth: () => void;
  /**
   * Task 6 discovery wiring; the composition root (task 16) injects it.
   * Until then the list renders empty and manual add stays inert.
   */
  discovery?: MobileDiscovery;
}

const t = createTranslator(DEFAULT_LANGUAGE);

// Status label color per model status key (task 3 keys); unknown keys fall
// back to muted.
const STATUS_COLOR: Record<string, string> = {
  'torrserver.status.ok': colors.ok,
  'torrserver.status.auth_required': colors.accent,
  'torrserver.status.self_signed': colors.accent,
  'torrserver.status.unreachable': colors.muted,
  'torrserver.status.probing': colors.muted,
};

// Demo instance version behind the «нужен ключ» row. The real instance
// version comes from TorrServer GET /version once the mDNS bridge (ADR-033)
// lands; the placeholder is older than the current GitHub release so the
// update modal is exercisable on device.
const DEMO_SERVER_VERSION = 'MatriX.151';

export function TorrServerScreen({ onConnected, onRequireAuth, discovery }: Props) {
  const [rows, setRows] = useState<TorrServerRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [nsdDenied, setNsdDenied] = useState(false);
  const [manualUrl, setManualUrl] = useState('');
  const [manualError, setManualError] = useState(false);
  const [update, setUpdate] = useState<TorrServerRelease | null>(null);
  // CodeRabbit PR #79: a failed release-page handoff must stay visible and
  // retryable instead of closing the prompt.
  const [updateError, setUpdateError] = useState(false);

  // Refresh = restart providers (backend endpoint re-fetched) + re-probe
  // every stored source; statuses feed the task 3 row model.
  const loadAll = useCallback(async () => {
    if (discovery === undefined) return;
    setLoading(true);
    setLoadError(false);
    try {
      const sources = await discovery.refresh();
      const active = await discovery.getActive();
      const statuses = await discovery.probeAll();
      setRows(buildTorrServerRows(sources, active?.sourceId ?? null, statuses));
    } catch {
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  }, [discovery]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      if (discovery !== undefined) {
        // Task 9: denial makes the mDNS provider a no-op — surface the hint
        // (Android only; iOS has no native module in this slice).
        const granted = await ensureNsdPermission();
        if (!cancelled && Platform.OS === 'android' && !granted) {
          setNsdDenied(true);
        }
      }
      await loadAll();
    })();
    return () => {
      cancelled = true;
    };
  }, [discovery, loadAll]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const seen = await loadSeenVersion();
      const latest = await fetchLatestTorrServerRelease();
      if (cancelled || latest === null) {
        return;
      }
      const base = seen ?? DEMO_SERVER_VERSION;
      if (isNewerRelease(latest.tag, base)) {
        setUpdate(latest);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  function dismissUpdate() {
    setUpdateError(false);
    if (update !== null) {
      // CodeRabbit PR #79: a rejected save must not interrupt navigation.
      void saveSeenVersion(update.tag).catch(() => undefined);
    }
    setUpdate(null);
  }

  // ADR-018: selection is explicit (a tap on Select). auth_required rows open
  // the auth modal (task 13 wires the credential flow); other rows go Home.
  function onSelect(row: TorrServerRow) {
    if (discovery === undefined) return;
    void (async () => {
      try {
        await discovery.select(row.sourceId);
      } catch {
        // Unknown source (removed since render): resync the list.
        await loadAll();
        return;
      }
      if (row.statusKey === 'torrserver.status.auth_required') {
        onRequireAuth();
      } else {
        onConnected();
      }
    })();
  }

  function onRemove(sourceId: string) {
    if (discovery === undefined) return;
    void discovery
      .remove(sourceId)
      .then(() => loadAll())
      .catch(() => setLoadError(true));
  }

  function onAddManual() {
    if (discovery === undefined) return;
    const baseUrl = manualUrl.trim();
    if (baseUrl === '') return;
    void (async () => {
      try {
        await discovery.addManual({ baseUrl });
        setManualUrl('');
        setManualError(false);
        await loadAll();
      } catch {
        // store.addManual rejects invalid URLs (parseBaseUrl).
        setManualError(true);
      }
    })();
  }

  return (
    <View style={styles.container}>
      <Text style={styles.title}>TorrServer</Text>

      <OmpButton label={t('torrserver.search')} onPress={() => void loadAll()} />

      {loading ? <Text style={styles.hint}>{t('torrserver.loading')}</Text> : null}
      {loadError ? <Text style={styles.errorText}>{t('torrserver.error')}</Text> : null}
      {nsdDenied ? <Text style={styles.errorText}>{t('torrserver.mdns.denied')}</Text> : null}

      {!loading && !loadError && rows.length === 0 ? (
        <Text style={styles.hint}>{t('torrserver.empty')}</Text>
      ) : null}

      {rows.map((row) => (
        <View key={row.sourceId} style={styles.sourceRow}>
          <View style={styles.sourceHead}>
            <View
              style={[
                styles.dot,
                row.statusKey === 'torrserver.status.ok'
                  ? { backgroundColor: colors.ok }
                  : styles.dotOutline,
              ]}
            />
            <Text style={styles.rowTitle} numberOfLines={1}>
              {row.title}
            </Text>
            {row.isActive ? (
              <Text style={[styles.rowStatus, { color: colors.ok }]}>
                {t('torrserver.row.active')}
              </Text>
            ) : null}
          </View>
          <Text style={styles.rowSubtitle} numberOfLines={1}>
            {row.subtitle}
          </Text>
          <Text style={[styles.rowStatus, { color: STATUS_COLOR[row.statusKey] ?? colors.muted }]}>
            {t(row.kindLabelKey)} · {t(row.statusKey)}
          </Text>
          <View style={styles.rowActions}>
            <View style={styles.rowAction}>
              <OmpButton
                label={t('torrserver.select')}
                onPress={() => onSelect(row)}
                radiusOverride={radius.sm}
                padHorizontal={8}
              />
            </View>
            {row.isRemovable ? (
              <View style={styles.rowAction}>
                <OmpButton
                  label={t('torrserver.remove')}
                  variant="ghost"
                  onPress={() => onRemove(row.sourceId)}
                  radiusOverride={radius.sm}
                  padHorizontal={8}
                />
              </View>
            ) : null}
          </View>
        </View>
      ))}

      <Text style={styles.warning}>{t('torrserver.warning')}</Text>

      <Text style={styles.label}>{t('torrserver.manual')}</Text>
      <View style={styles.inputRow}>
        <View style={styles.inputFlex}>
          <OmpInput
            placeholder={t('torrserver.manual.placeholder')}
            value={manualUrl}
            onChangeText={setManualUrl}
            onClear={() => setManualUrl('')}
          />
        </View>
        <View style={styles.addButton}>
          <OmpButton label={t('torrserver.add')} onPress={onAddManual} padHorizontal={8} />
        </View>
      </View>
      {manualError ? (
        <Text style={styles.errorText}>{t('torrserver.manual.invalid')}</Text>
      ) : null}

      <OmpButton label="Установить на устройство" onPress={onConnected} radiusOverride={radius.sm} />

      <Text style={styles.label}>Аккаунт</Text>
      <Text style={styles.accountText}>Telegram: не привязан</Text>
      <OmpButton label="Привязать Telegram" radiusOverride={radius.sm} />
      <OmpButton label="Сохранить" onPress={onConnected} />

      {update !== null ? (
        <View style={styles.overlay}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>Доступно обновление TorrServer</Text>
            <Text style={styles.modalSubtitle}>
              Вышла новая версия {update.tag} — обновите TorrServer.
            </Text>
            <OmpButton
              label="Обновить"
              onPress={() => {
                void (async () => {
                  setUpdateError(false);
                  try {
                    // CodeRabbit PR #79: the seen-version tag is saved only
                    // after a successful handoff, so a failed open stays
                    // retryable instead of silently consuming this release.
                    await Linking.openURL(update.url);
                  } catch {
                    setUpdateError(true);
                    return;
                  }
                  await saveSeenVersion(update.tag).catch(() => undefined);
                  setUpdate(null);
                })();
              }}
            />
            {updateError ? (
              <Text style={styles.modalError}>Не удалось открыть страницу релиза</Text>
            ) : null}
            <Pressable style={styles.modalCancel} onPress={dismissUpdate}>
              <Text style={styles.modalCancelText}>Пропустить</Text>
            </Pressable>
          </View>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.bg,
    paddingTop: 20,
    paddingHorizontal: 16,
    gap: 12,
  },
  title: {
    color: colors.text,
    fontSize: fontSize.title,
    fontWeight: fontWeight.bold,
    lineHeight: 24,
  },
  sourceRow: {
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    padding: 12,
    gap: 6,
  },
  sourceHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  dot: {
    width: 16,
    height: 16,
    borderRadius: 8,
  },
  dotOutline: {
    borderWidth: 2,
    borderColor: colors.muted,
  },
  rowTitle: {
    flex: 1,
    color: colors.text,
    fontSize: fontSize.lg,
    fontWeight: fontWeight.medium,
  },
  rowSubtitle: {
    color: colors.muted,
    fontSize: fontSize.base,
    fontWeight: fontWeight.regular,
  },
  rowStatus: {
    fontSize: fontSize.base,
    fontWeight: fontWeight.medium,
  },
  rowActions: {
    flexDirection: 'row',
    gap: 8,
  },
  rowAction: {
    flex: 1,
  },
  hint: {
    color: colors.muted,
    fontSize: fontSize.base,
    fontWeight: fontWeight.regular,
  },
  errorText: {
    color: colors.accent,
    fontSize: fontSize.base,
    fontWeight: fontWeight.regular,
    lineHeight: 14,
  },
  warning: {
    color: colors.accent,
    fontSize: fontSize.base,
    fontWeight: fontWeight.regular,
    lineHeight: 14,
  },
  label: {
    color: colors.muted,
    fontSize: fontSize.base,
    fontWeight: fontWeight.semibold,
  },
  inputRow: {
    flexDirection: 'row',
    gap: 16,
  },
  inputFlex: {
    flex: 1,
  },
  addButton: {
    width: 96,
  },
  accountText: {
    color: colors.muted,
    fontSize: fontSize.lg,
    fontWeight: fontWeight.regular,
  },
  // Update modal — same overlay/card pattern as AuthModal (owner 2026-12-25).
  overlay: {
    ...StyleSheet.absoluteFill,
    backgroundColor: colors.overlay,
    justifyContent: 'flex-start',
  },
  modalCard: {
    marginTop: 248,
    marginHorizontal: 16,
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    padding: 16,
    gap: 12,
  },
  modalTitle: {
    color: colors.text,
    fontSize: fontSize.xxl,
    fontWeight: fontWeight.bold,
    lineHeight: 19,
  },
  modalSubtitle: {
    color: colors.muted,
    fontSize: fontSize.base,
    fontWeight: fontWeight.regular,
  },
  modalCancel: {
    height: 44,
    backgroundColor: colors.bg,
    borderRadius: radius.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modalError: {
    color: colors.accent,
    fontSize: fontSize.base,
    lineHeight: 14,
  },
  modalCancelText: {
    color: colors.muted,
    fontSize: fontSize.xl,
    fontWeight: fontWeight.semibold,
  },
});