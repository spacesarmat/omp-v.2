---
type: research
status: approved (владелец, 2026-12-11 - направление подтверждено; факты верифицированы 2027-01-01, ADR-038 утверждён)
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

- `07-Integrations/Player Integration.md` (status: approved 2027-01-01):
  общий **Player API**, чтобы UI/сценарии не зависели от движка; Android -
  свой адаптер на Media3/ExoPlayer, iOS - свой Swift-модуль на
  AVPlayer/AVFoundation (ADR-038, approved 2027-01-01); 2160player и
  react-native-video как основной движок не используются. Контракты
  описывают: playback state, media source, tracks, subtitles, seek, volume,
  errors, capabilities, lifecycle.
- ТЗ миграции RN (владелец, 2026-12-11): Android - Media3/ExoPlayer;
  iOS - AVPlayer; Mobile3 и AVPlayer НЕ считать идентичными -
  capabilities-модель обязательна (ТЗ §8).
- ADR-015/018: источник потока - TorrServer (`/stream`, HLS master.m3u8
  через `/gst/.../master.m3u8`); без DRM-требований в v1 (локальный
  TorrServer, LAN/cloud по TLS с подтверждённым fingerprint).
- Research Index: 2160player - приоритетная тема; research выполнен, факты
  проверены 2027-01-01, решение принято в ADR-038.

## Кандидаты (статус верификации)

### Android

| Кандидат | Роль | Статус фактов |
|---|---|---|
| **Media3 / ExoPlayer** (androidx.media3) | Нативный движок; официальный преемник ExoPlayer | Проверено 2027-01-01: стабильная 1.11.2 (release notes 2026-12-15), 1.12.0-rc02; Apache-2.0; minSdk 23, в 1.12 - 24 (проект minSdk 24, compileSdk 37); HLS/DASH/progressive, субтитры WebVTT/TTML/SubRip/SSA/ASS; выбран (ADR-038) |
| **2160player** | Кандидат из Player Integration doc | Проверено 2027-01-01: 0.2.26 (2026-11-12), GPL-3.0 (встраивание `player-core` требует GPL-3.0 для приложения), только Android, minSdk 24, compileSdk 37, Media3 + FFmpeg (nextlib), Compose, репозиторий с 2026-10-06, RN-моста и iOS нет, FFmpeg ~8 МБ на ABI; отклонён (ADR-038) |
| **react-native-video** | RN-обёртка над нативными движками | Проверено 2027-01-01: 6.20.0 (2026-11-27), MIT, Media3 1.8.0, v6 - Old + New через interop; v7.0.0-rc.0 (2026-11-30) требует RN >= 0.84 и nitro-modules >= 0.37.2; не основной движок (ADR-038) |
| **Кастомный TurboModule поверх Media3** | Полный контроль lifecycle/capabilities | Выбран вместе с Player API (ADR-038) |

### iOS

| Кандидат | Роль | Статус фактов |
|---|---|---|
| **AVPlayer / AVFoundation** | Системный движок; документированный кандидат | Выбран (ADR-038) через собственный Swift-модуль; проверка форматов, background modes, AVAudioSession и App Store compliance вынесена в spike/приёмку iOS (нужны macOS и устройство) |
| **react-native-video** | RN-обёртка (на iOS - AVPlayer под капотом) | Не основной движок (ADR-038) |
| **Кастомный модуль поверх AVPlayer** | Контроль AVAudioSession/фонов/audio-focus | Выбран вместе с Player API (ADR-038) |

## Чек-лист верификации (закрыт 2027-01-01)

1. 2160player: license GPL-3.0 (встраивание `player-core` требует GPL-3.0
   для приложения, Intent API - нет); API (фасад `Player2160`, Intent,
   `player-core`); packaging (модуль, `includeBuild`, mavenLocal, GitHub
   Packages, AAR); версия 0.2.26 (2026-11-12); minSdk 24, compileSdk 37;
   Media3 + FFmpeg (nextlib), Compose; RN-моста и iOS нет. Закрыто.
2. Media3: стабильная 1.11.2, 1.12.0-rc02; Apache-2.0; minSdk 23, в 1.12
   - 24; интеграция с RN 0.89 через собственный нативный адаптер; HLS,
   progressive, субтитры WebVTT/TTML/SubRip/SSA/ASS, CEA-608/708 в FMP4.
   Закрыто.
3. react-native-video: 6.20.0 (2026-11-27), MIT, v6 Maintained и Old + New
   через interop, Media3 1.8.0; v7.0.0-rc.0 требует RN >= 0.84 и
   nitro-modules >= 0.37.2. Закрыто.
4. Legal: Media3 Apache-2.0, AVFoundation системный, GPL-обременения нет;
   вариант 2160player отклонён. Закрыто.
5. AVPlayer: форматы, background modes, AVAudioSession и App Store compliance
   - остаётся в spike/приёмке iOS (нужны macOS и устройство, ADR-038).
6. Capabilities-матрица Android vs iOS - вход в полный контракт Player API;
   уточняется в спеке Player Integration и в spike.

## Decision path

1. Верификация чек-листа - выполнено 2027-01-01.
2. Факты и ссылки внесены в этот документ и ADR-038; пункт Research Index
   закрыт.
3. ADR-038 «Player Engine and Player API» - approved 2027-01-01
   (вариант A, границы v1, TLS-доверие A, Android первым).
4. Следующий шаг - spike на S21 и реализация в Фазе 5 (аудит §8);
   device-верификация iOS - при наличии macOS и устройства.

## Related Documents

- `07-Integrations/Player Integration.md`, `15-Research/Research Index.md`,
  ADR-015, ADR-018, ADR-022, ADR-023,
  `docs/architecture/react-native-migration-audit.md` §9.4.
