---
type: research
status: approved (владелец, 2026-12-11 — направление подтверждено; факты не верифицированы, чек-лист открыт)
date: 2026-12-11
tags: [research, player, media, mobile]
---

# Research: Media Player Candidates (mobile, RN)

## Назначение

Закрыть приоритетный research-пункт `15-Research/Research Index.md`
«2160player: API, лицензия, packaging и playback lifecycle» и подготовить
основание для ADR «Player API + движок» до Фазы 5 миграции RN (ADR-022).
Документ одобрен владельцем как направление (2026-12-11): факты ниже помечены
статусом верификации; всё, что не
проверено, вынесено в чек-лист и НЕ используется как основание для
решения.

## Документированный базис (что уже принято/зафиксировано)

- `07-Integrations/Player Integration.md` (status: proposed): создать
  общий **Player API**, чтобы UI/сценарии не зависели от движка; Android —
  2160player «рассматривается как нативный playback component после
  проверки API, лицензии, packaging и lifecycle»; iOS — AVFoundation
  кандидат через Swift bridge. Контракты описывают: playback state, media
  source, tracks, subtitles, seek, volume, errors, capabilities, lifecycle.
- ТЗ миграции RN (владелец, 2026-12-11): Android — Media3/ExoPlayer;
  iOS — AVPlayer; Mobile3 и AVPlayer НЕ считать идентичными —
  capabilities-модель обязательна (ТЗ §8).
- ADR-015/018: источник потока — TorrServer (`/stream`, HLS master.m3u8
  через `/gst/.../master.m3u8`); без DRM-требований в v1 (локальный
  TorrServer, LAN/cloud по TLS с подтверждённым fingerprint).
- Research Index: 2160player — приоритетная тема, research не сделан.

## Кандидаты (статус верификации)

### Android

| Кандидат | Роль | Статус фактов |
|---|---|---|
| **Media3 / ExoPlayer** (androidx.media3) | Нативный движок; официальный преемник ExoPlayer | Требует проверки: текущая версия, license (Apache-2.0 — требует подтверждения), packaged-размер, статус поддержки 2026 |
| **2160player** | Кандидат из Player Integration doc | **Не проверен вообще**: license, API, packaging, ABI, lifecycle, remote controls, форматы — все открытые вопросы (приоритет Research Index) |
| **react-native-video** | RN-обёртка над нативными движками (на Android исторически ExoPlayer/Media3) | Требует проверки: текущая версия, какой движок под капотом в 2026, лицензии обёртки и движка, совместимость с RN 0.8x / New Architecture |
| **Кастомный TurboModule поверх Media3** | Полный контроль lifecycle/capabilities | Требует оценки стоимости разработки vs обёртка; fallback-вариант |

### iOS

| Кандидат | Роль | Статус фактов |
|---|---|---|
| **AVPlayer / AVFoundation** | Системный движок; документированный кандидат | Требует проверки: supported форматы (HLS yes), background modes, AVAudioSession, App Store compliance для стриминга с LAN-сервера |
| **react-native-video** | RN-обёртка (на iOS — AVPlayer под капотом) | Требует проверки (см. Android) |
| **Кастомный модуль поверх AVPlayer** | Контроль AVAudioSession/фонов/audio-focus | Fallback-вариант |

## Открытые вопросы (чек-лист верификации)

1. 2160player: license (open/core-only?), API surface, packaging (AAR/
   source), ABI-покрытие, playback lifecycle, поддержка remote controls
   (TV-сценарий не целевой для mobile, но фиксируем), активность разработки
   2025–2026. **Источник: GitHub/upstream-документация + license-файл.**
2. Media3: актуальная стабильная версия; license; минимальный SDK;
   интеграция с RN 0.8x (через обёртку или TurboModule); поддержка HLS и
   subtitle tracks (WebVTT/CEA-608).
3. react-native-video: версия, maintained status, какой движок на Android/
   iOS в актуальной мажорной ветке, license, New Architecture-совместимость.
4. AVPlayer: форматы (HLS TS/fMP4), background audio restrictions App
   Store для LAN-стриминга, AVAudioSession categories для video.
5. Capabilities-матрица Android vs iOS (tracks, subtitles, seek-granularity,
   volume, error taxonomy) — вход в контракт Player API.
6. Legal: распространение/лицензии зависимостей в составе APK/IPA (security-
   правила; ADR-015-подход к GPL-производным для TorrServer-бинарников —
   плеерные библиотеки не GPL-производные, но license-совместимость
   фиксировать в ADR).

## Decision path

1. Верификация чек-листа (web/репозитории/документация upstream).
2. Обновить этот документ фактами + ссылки; закрыть пункт Research Index.
3. ADR «Player API + engine choice» (status: proposed → approved) —
   контракты по чек-листу Player Integration + выбор движка на платформу.
4. Только после ADR — реализация в Фазе 5 (ADR-022); device-верификация
   воспроизведения на S21 (Android) и при наличии macOS/устройства (iOS).

## Related Documents

- `07-Integrations/Player Integration.md`, `15-Research/Research Index.md`,
  ADR-015, ADR-018, ADR-022, ADR-023,
  `docs/architecture/react-native-migration-audit.md` §9.4.
