/**
 * WP6 local-to-account transfer prompt. Shows only the local data counts and
 * profile names, asks for explicit confirmation, lets the user choose the
 * target personal profile, and offers profile creation or map/rename when the
 * account profile setup needs it.
 */
import { useEffect, useState } from 'react';
import {
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import type { ReconciliationDecision } from '@omp/userdata';
import { OmpButton, OmpInput } from './components';
import { colors, fontSize, fontWeight, radius } from './tokens';
import type { LocalTransferPrompt } from '../services/localTransfer';

interface Props {
  prompt: LocalTransferPrompt;
  onTransfer: (profileId: string) => Promise<boolean>;
  onCreateProfile: () => Promise<boolean>;
  onResolveReconciliation: (decision: ReconciliationDecision) => Promise<boolean>;
  onDecline: () => void;
}

function visibilityLabel(familyVisible: boolean): string {
  return familyVisible ? 'виден семье' : 'личный';
}

export function LocalTransferModal({
  prompt,
  onTransfer,
  onCreateProfile,
  onResolveReconciliation,
  onDecline,
}: Props) {
  const [selectedProfileId, setSelectedProfileId] = useState('');
  const [renameName, setRenameName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setSelectedProfileId(
      prompt.reconciliation?.nameCandidate?.profileId ??
        prompt.profiles[0]?.profileId ??
        '',
    );
    setRenameName('');
    setError(null);
  }, [prompt]);

  function run(action: () => Promise<boolean>): void {
    if (busy) return;
    setBusy(true);
    setError(null);
    void (async () => {
      try {
        const ok = await action();
        if (!ok) setError('Не удалось выполнить действие');
      } catch {
        setError('Не удалось выполнить действие');
      } finally {
        setBusy(false);
      }
    })();
  }

  return (
    <KeyboardAvoidingView
      style={styles.fill}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <View style={styles.overlay}>
        <ScrollView
          style={styles.scroll}
          contentContainerStyle={styles.scrollInner}
          keyboardShouldPersistTaps="handled"
        >
          <View style={styles.card}>
            <Text style={styles.title}>Перенести данные в аккаунт?</Text>
            <Text style={styles.subtitle}>
              История: {prompt.counts.history}, прогресс: {prompt.counts.progress}, список: {prompt.counts.watchlist}
            </Text>

            {prompt.reconciliation !== undefined ? (
              <>
                <Text style={styles.subtitle}>
                  Профиль «{prompt.reconciliation.localName}» конфликтует с профилем аккаунта. Выберите действие.
                </Text>
                {prompt.reconciliation.candidates.map((candidate) => (
                  <OmpButton
                    key={candidate.profileId}
                    label={`Объединить с «${candidate.name}» (${visibilityLabel(candidate.familyVisible)})`}
                    disabled={busy}
                    onPress={() =>
                      run(() =>
                        onResolveReconciliation({
                          kind: 'map',
                          serverProfileId: candidate.profileId,
                          targetFamilyVisible: candidate.familyVisible,
                        }),
                      )
                    }
                  />
                ))}
                <OmpInput
                  placeholder="Новое имя профиля"
                  value={renameName}
                  onChangeText={setRenameName}
                />
                <OmpButton
                  label="Переименовать"
                  disabled={busy || renameName.trim() === ''}
                  onPress={() => {
                    const name = renameName.trim();
                    if (name === '') return;
                    run(() => onResolveReconciliation({ kind: 'rename', newName: name }));
                  }}
                />
              </>
            ) : prompt.profiles.length === 0 ? (
              <>
                <Text style={styles.subtitle}>
                  В аккаунте нет профиля. Создайте «Мой профиль», чтобы перенести данные.
                </Text>
                <OmpButton
                  label="Создать «Мой профиль»"
                  loading={busy}
                  disabled={busy}
                  onPress={() => run(onCreateProfile)}
                />
              </>
            ) : (
              <>
                <Text style={styles.subtitle}>Выберите профиль аккаунта:</Text>
                {prompt.profiles.map((profile) => {
                  const selected = profile.profileId === selectedProfileId;
                  return (
                    <Pressable
                      key={profile.profileId}
                      onPress={() => setSelectedProfileId(profile.profileId)}
                      style={[styles.option, selected ? styles.optionActive : null]}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                    >
                      <Text
                        style={[
                          styles.optionText,
                          selected ? styles.optionTextActive : null,
                        ]}
                      >
                        {profile.name} · {visibilityLabel(profile.familyVisible)}
                      </Text>
                    </Pressable>
                  );
                })}
                <OmpButton
                  label="Перенести"
                  loading={busy}
                  disabled={busy || selectedProfileId === ''}
                  onPress={() => {
                    if (selectedProfileId === '') return;
                    run(() => onTransfer(selectedProfileId));
                  }}
                />
              </>
            )}

            {error !== null ? <Text style={styles.error}>{error}</Text> : null}
            <Pressable
              onPress={onDecline}
              disabled={busy}
              style={styles.cancel}
              accessibilityRole="button"
            >
              <Text style={styles.cancelText}>Не сейчас</Text>
            </Pressable>
          </View>
        </ScrollView>
      </View>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  fill: {
    ...StyleSheet.absoluteFill,
  },
  overlay: {
    flex: 1,
    backgroundColor: colors.overlay,
  },
  scroll: {
    flex: 1,
  },
  scrollInner: {
    flexGrow: 1,
    justifyContent: 'flex-start',
  },
  card: {
    marginTop: 180,
    marginHorizontal: 16,
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    padding: 16,
    gap: 12,
  },
  title: {
    color: colors.text,
    fontSize: fontSize.xxl,
    fontWeight: fontWeight.bold,
    lineHeight: 19,
  },
  subtitle: {
    color: colors.muted,
    fontSize: fontSize.base,
    fontWeight: fontWeight.regular,
    lineHeight: 16,
  },
  option: {
    minHeight: 44,
    borderRadius: radius.sm,
    borderWidth: 1.5,
    borderColor: colors.surface,
    backgroundColor: colors.bg,
    justifyContent: 'center',
    paddingHorizontal: 12,
  },
  optionActive: {
    borderColor: colors.accent,
  },
  optionText: {
    color: colors.text,
    fontSize: fontSize.xl,
    fontWeight: fontWeight.medium,
  },
  optionTextActive: {
    color: colors.accent,
  },
  error: {
    color: colors.accent,
    fontSize: fontSize.base,
    lineHeight: 14,
  },
  cancel: {
    height: 44,
    backgroundColor: colors.bg,
    borderRadius: radius.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cancelText: {
    color: colors.muted,
    fontSize: fontSize.xl,
    fontWeight: fontWeight.semibold,
  },
});
