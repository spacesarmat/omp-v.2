/**
 * TorrServer screen — Penpot board «TorrServer / Mobile» (400,0): single
 * screen (owner option A): search / manual input / account. All values from
 * the board dump 2026-12-25; demo instances are placeholders until the
 * backend mDNS bridge (ADR-033) lands.
 * Owner 2026-12-25: TorrServer update check — the latest GitHub release
 * (YouROK/TorrServer) is compared with the connected instance version; when
 * it is newer, an update modal asks the owner to update (once per release,
 * dismissals persisted in AsyncStorage).
 */
import { useEffect, useState } from 'react';
import { Linking, Pressable, StyleSheet, Text, View } from 'react-native';
import { colors, fontSize, fontWeight, radius } from './tokens';
import { OmpButton, OmpInput } from './components';
import {
  fetchLatestTorrServerRelease,
  isNewerRelease,
  loadSeenVersion,
  saveSeenVersion,
  type TorrServerRelease,
} from '../data/torrserver-update';

interface Props {
  onConnected: () => void;
  onRequireAuth: () => void;
}

// Demo instance version behind the «нужен ключ» row. The real instance
// version comes from TorrServer GET /version once the mDNS bridge (ADR-033)
// lands; the placeholder is older than the current GitHub release so the
// update modal is exercisable on device.
const DEMO_SERVER_VERSION = 'MatriX.151';

export function TorrServerScreen({ onConnected, onRequireAuth }: Props) {
  const [manualUrl, setManualUrl] = useState('');
  const [update, setUpdate] = useState<TorrServerRelease | null>(null);
  // CodeRabbit PR #79: a failed release-page handoff must stay visible and
  // retryable instead of closing the prompt.
  const [updateError, setUpdateError] = useState(false);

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

  return (
    <View style={styles.container}>
      <Text style={styles.title}>TorrServer</Text>

      <OmpButton label="Найти в сети" onPress={onConnected} />

      <Pressable style={styles.row} onPress={onConnected}>
        <View style={[styles.dot, { backgroundColor: colors.ok }]} />
        <Text style={styles.rowText} numberOfLines={1}>
          TorrServer · 192.168.1.121:8090
        </Text>
        <Text style={[styles.rowStatus, { color: colors.ok }]}>ok</Text>
      </Pressable>

      <Pressable style={styles.row} onPress={onRequireAuth}>
        <View style={[styles.dot, styles.dotOutline]} />
        <Text style={styles.rowText} numberOfLines={1}>
          MatriX.152 · 192.168.1.191:5665
        </Text>
        <Text style={[styles.rowStatus, { color: colors.accent }]}>нужен ключ</Text>
      </Pressable>

      <Text style={styles.warning}>
        ⚠ Экземпляры найдены в чужой сети - подключайтесь, только если доверяете источнику.
      </Text>

      <Text style={styles.label}>Вручную</Text>
      <View style={styles.inputRow}>
        <View style={styles.inputFlex}>
          <OmpInput
            placeholder="http://адрес:порт"
            value={manualUrl}
            onChangeText={setManualUrl}
            onClear={() => setManualUrl('')}
          />
        </View>
        <View style={styles.addButton}>
          <OmpButton label="Добавить" onPress={onConnected} padHorizontal={8} />
        </View>
      </View>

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
  row: {
    height: 48,
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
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
  rowText: {
    flex: 1,
    color: colors.text,
    fontSize: fontSize.lg,
    fontWeight: fontWeight.medium,
  },
  rowStatus: {
    fontSize: fontSize.base,
    fontWeight: fontWeight.medium,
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