---
type: adr
id: ADR-038
status: approved
date: 2026-12-30
updated: 2027-01-01
decision_owner: spacesarmat (repository owner)
tags: [adr, mobile, player, video, media3, react-native]
---

# ADR-038: Player Engine and Player API для мобильного клиента

## Status

Approved (2027-01-01, решение владельца: вариант A, границы v1, вариант TLS A,
порядок Android первым). Документ подготовлен 2026-12-30. Код плеера не
реализован. Номер 038 - следующий после последнего принятого ADR-037.

## Context

- Мобильный клиент - React Native 0.89.0, Hermes, New Architecture, bare-проект
  `apps/mobile` (ADR-022). Плеера в коде ещё нет: это greenfield-компонент.
- ADR-022 D6 требует держать платформенные возможности за интерфейсами общих
  слоёв, а реализации размещать в `apps/mobile/src/platform/`. Для плеера это
  будущий `Player API`.
- ТЗ миграции RN (владелец, 2026-12-11) фиксирует Android - Media3/ExoPlayer,
  iOS - AVPlayer, при этом Media3 и AVPlayer нельзя считать идентичными:
  нужна модель capabilities.
- Источник потока - TorrServer: progressive HTTP/HTTPS `/stream` и HLS
  `/gst/.../master.m3u8` (ADR-015, ADR-018). LAN HTTP разрешён политикой
  cleartext (ADR-032). DRM в v1 не требуется.
- `07-Integrations/Player Integration.md` (proposed) перечисляет области
  контракта Player API: состояние, источник, дорожки, субтитры, seek,
  громкость, ошибки, capabilities, lifecycle. Сам контракт ещё не описан;
  спека обновлена вместе с утверждением ADR 2027-01-01.
- `15-Research/Media Player Candidates.md` (approved как направление
  2026-12-11) оставил факты по движкам непроверенными. Этот ADR закрывает
  фактическую часть сравнения на 2026-12-30.
- В `apps/mobile` уже есть собственные нативные модули (`OmpTls`, `OmpNsd`,
  `OmpWifi`, torrent-engine через Rust FFI; secure storage - библиотека
  `react-native-keychain`), поэтому собственный мост к Media3/AVPlayer не
  создаёт новый архитектурный класс.

## Verified Facts (2026-12-30)

| Вариант | Проверенные факты |
|---|---|
| **Media3 / ExoPlayer** (`androidx.media3`) | Стабильная версия 1.11.2 (release notes 2026-12-15; страница AndroidX обновлена 2026-12-21); 1.12.0-rc02 - предрелиз. Лицензия Apache-2.0. Только Android. minSdk 23; в 1.12 minSdk поднят до 24 (у проекта minSdk 24). Это движок/библиотека, а не RN-компонент: нужен собственный нативный модуль и view-компонент. HLS, DASH, SmoothStreaming, progressive HTTP; субтитры WebVTT, TTML, SubRip, SSA/ASS; CEA-608/708 в FMP4 с SCTE-дескрипторами. FFmpeg-расширения для дополнительных аудиокодеков опциональны и по умолчанию не входят. 4K/HDR/HEVC/AV1/Dolby Vision зависят от аппаратного декодера устройства. iOS не поддерживает. |
| **react-native-video** | Стабильная версия 6.20.0 (npm, 2026-11-27); лицензия MIT; проект активно сопровождается. Android: Media3 1.8.0 (в 6.20.0), HLS/DASH/SmoothStreaming; iOS: AVPlayer/AVKit. Поддерживает DRM, PiP, дорожки, внешние субтитры, headers, фоновое воспроизведение. Ветка v6: Old + New Architecture через interop layer; ветка v7.0.0-rc.0 (2026-11-30) даёт полную поддержку New Architecture (Fabric/Nitro), требует RN >= 0.84 и `react-native-nitro-modules` >= 0.37.2. v7 пока не стабильна; v6 использует Media3 1.8.0 и interop-слой. |
| **2160player** (`spacesarmat/2160player`) | Версия 0.2.26 (2026-11-12); лицензия GPL-3.0. Только Android (телефон и Android TV), minSdk 24, compileSdk 37. Kotlin + Jetpack Compose + Media3 1.11.1 + FFmpeg (nextlib 1.11.1-0.16.0). Есть библиотека `player-core` для встраивания и Intent API для отдельного установленного приложения. Документация `docs/EMBEDDING.md` прямо указывает: приложение со встроенным `player-core` должно быть открытым под GPL-3.0; Intent API этого не требует, но требует отдельного приложения у пользователя. FFmpeg добавляет около 8 МБ на каждую ABI. RN-моста и iOS-версии нет. Репозиторий создан 2026-10-06, находится в ранней версии 0.2.x. |

## Comparison

| Критерий | Media3 (Android) | react-native-video | 2160player |
|---|---|---|---|
| Платформы | Android | Android + iOS | Android |
| Движок | Media3/ExoPlayer | Media3 на Android, AVPlayer на iOS | Media3 + FFmpeg, UI на Compose |
| Лицензия | Apache-2.0 | MIT | GPL-3.0 |
| Связь с RN 0.89 / New Architecture | Нужен собственный TurboModule/нативный модуль | v6 - interop, v7 - RC с полной New Architecture | Нет RN-интеграции: Intent или встраивание Android-библиотеки |
| Потоки TorrServer | Progressive, HLS через `media3-exoplayer-hls` | Progressive и HLS через обёртку | Progressive, HLS, DASH, RTSP и др. |
| Субтитры и дорожки | Гибко: внешние WebVTT/TTML/SubRip/ASS, CEA-608/708, выбор дорожек | Есть внешние субтитры и выбор дорожек, но поверх API обёртки | Богатый набор (ASS, SRT, внешние озвучки, главы), но в собственном Compose-UI |
| Контроль lifecycle и capabilities | Полный | Ограничен API обёртки; часть деталей скрыта | Полный на Android, но связан с `player-core` и Compose |
| Фон, PiP, audio focus | Через Media3 Session/MediaSession и код приложения | Есть готовые props/события | Есть MediaSession/PiP в Android-библиотеке |
| Обновления и риски | Официальная библиотека AndroidX, стабильный релиз | Активный проект, но переход v6 -> v7; версия Media3 зависит от обёртки | Ранняя версия 0.2.x; GPL-3.0; только Android; тянет FFmpeg и Compose |
| Стоимость внедрения | Средняя: мост, view-компонент, события, capabilities | Ниже на старте, но маппинг в Player API и обход ограничений всё равно нужны | Высокая и блокирующая для iOS/лицензии |

## Decision Drivers

- Единый Player API, через который UI и сценарии не зависят от движка.
- Явная модель capabilities: различия Android и iOS не скрываются.
- Требование ТЗ: Media3/ExoPlayer на Android, AVPlayer на iOS.
- Потоки TorrServer по LAN HTTP, включая seek и HLS, без WebView.
- Минимум сторонних зависимостей и отсутствие GPL-обременения в APK/IPA
  до отдельного юридического решения (подход ADR-015).
- Полный контроль lifecycle, audio focus, фонового режима, PiP, субтитров,
  дорожек и таксономии ошибок.
- Нужна предсказуемая траектория обновлений под New Architecture.

## Considered Options

### A. Player API + собственные нативные адаптеры Media3 и AVPlayer (рекомендуется)

Android-адаптер строится на Media3/ExoPlayer, iOS-адаптер - на
AVPlayer/AVFoundation. Оба подключаются к RN нативными модулями New
Architecture и реализуют один Player API. UI-контролы и экран плеера пишутся
на RN и работают только через Player API.

Плюсы: полный контроль, соответствие ТЗ, чистые лицензии, независимые
обновления Media3, нет прослойки-обёртки. Минусы: нужно написать и
сопровождать два нативных адаптера, события, view-компоненты и тесты на
устройствах; различия кодеков и субтитров придётся явно описать в
capabilities.

### B. react-native-video за Player API

Обёртка закрывает базовое воспроизведение и PiP быстрее. Однако это всё та же
пара Media3/AVPlayer, только через API обёртки: сложные сценарии (capabilities,
выбор дорожек, внешние субтитры, ошибки, буферизация, будущий локальный
движок) всё равно потребуют собственного слоя. Стабильная v6 работает с New
Architecture через interop и несёт Media3 1.8.0; v7 с полной New Architecture
пока RC и добавляет Nitro-зависимость. Обёртка полезна как быстрый прототип,
но как основной движок добавляет риск смены мажорной версии.

### C. 2160player

Встраивание `player-core` возможно только на Android, требует GPL-3.0 для
всего приложения и тянет FFmpeg, Compose и крупный плеерный UI. Intent API
требует установленного отдельного приложения и не даёт встроенного опыта.
Для iOS варианта нет вообще. Даже с учётом того, что репозиторий принадлежит
владельцу проекта, текущая лицензия и платформенная привязка не позволяют
использовать его как общий движок мобильного клиента без отдельного
лицензионного решения и отдельной iOS-реализации. Проект полезен как
источник идей и как самостоятельный продукт, но не как зависимость OMP
mobile в v1.

## Recommendation (approved 2027-01-01)

1. **Выбрать вариант A**: Player API в `apps/mobile/src/platform/` и два
   собственных нативных адаптера:
   - Android - Media3/ExoPlayer (стабильная ветка 1.11.x на момент
     реализации; версия фиксируется в новом
     `apps/mobile/android/gradle/libs.versions.toml`, которого пока нет и
     который создаётся при реализации);
   - iOS - AVPlayer/AVFoundation через Swift-модуль.
2. **Не использовать 2160player** в мобильном клиенте v1: ни `player-core`,
   ни Intent API. Причины: GPL-3.0, только Android, отсутствие RN-моста,
   крупная зависимость и ранняя версия.
3. **Не брать react-native-video как основной движок v1.** Допустим только
   отдельный временный spike для проверки потоков, без попадания в
   зависимости приложения. Если позже выяснится, что собственный адаптер не
   укладывается в срок, возврат к react-native-video возможен только за тем
   же Player API, на стабильной версии с полной поддержкой New Architecture,
   и оформляется поправкой к этому ADR.
4. **Player API - единственная точка входа для UI.** Экраны и фичи не
   импортируют классы Media3, AVPlayer или react-native-video. Контракт
   включает state, source, tracks, subtitles, seek, volume, errors,
   capabilities и lifecycle; конкретные ограничения платформы отражаются в
   capabilities, а не маскируются.
5. **Границы v1**: progressive HTTP/HTTPS и HLS из TorrServer, выбор
   аудиодорожки и субтитров, seek, resume, буферизация, ошибки, audio focus
   и lifecycle. DRM не входит в v1. Фоновое воспроизведение и PiP включаются
   только после отдельной проверки на Android и iOS; для iOS сохраняется
   ограничение: проверка на устройстве возможна только при наличии macOS и
   устройства.

## Player API: минимальный контракт событий для progress и history (draft)

Минимальный набор событий, нужный для записи `progress` и `history` по
ADR-039. Остальные части Player API (source, tracks, subtitles, seek,
volume, errors, capabilities) описываются отдельно.

```ts
type PlayerEvent =
  | { type: 'ready'; sessionId: string; at: number;
      durationMs: number | null }
  | { type: 'started'; sessionId: string; at: number;
      positionMs: number; durationMs: number | null }
  | { type: 'paused'; sessionId: string; at: number;
      positionMs: number; durationMs: number | null;
      reason: 'user' | 'background' | 'audio-focus' }
  | { type: 'position'; sessionId: string; at: number;
      positionMs: number; durationMs: number | null }
  | { type: 'ended'; sessionId: string; at: number;
      positionMs: number; durationMs: number }
  | { type: 'stopped'; sessionId: string; at: number;
      positionMs: number; durationMs: number | null;
      reason: 'user' | 'close' | 'switch' | 'error' };

onEvent(listener: (event: PlayerEvent) => void): () => void;
getSnapshot(): Promise<{
  state: 'idle' | 'loading' | 'ready' | 'playing' | 'paused' | 'ended' | 'error';
  positionMs: number;
  durationMs: number | null;
}>;
```

Правила:
- `sessionId` - идентификатор одного запуска плеера; `at` - epoch ms клиента.
- `ready` приходит, когда плеер готов; `durationMs` может быть `null`, если
  длительность ещё неизвестна. При первом получении длительности плеер
  сразу отправляет `position` с новым `durationMs`.
- `started` приходит при старте воспроизведения или resume с сохранённой
  позиции. `position` приходит во время воспроизведения не реже раза в
  10 секунд и сразу после завершения seek.
- `paused` приходит при паузе пользователем, уходе приложения в фон или
  потере audio focus. `ended` означает только естественный конец
  воспроизведения. Закрытие экрана, смена источника, ошибка и остановка
  пользователем дают `stopped`; у сеанса не более одного терминального
  события (`ended` или `stopped`).
- Перед освобождением ресурсов плеер отправляет `paused` или терминальное
  событие с последней позицией. Если экран закрывается без терминального
  события, слой интеграции берёт `getSnapshot()` (асинхронный, возвращает
  `Promise`) и сам сохраняет прогресс; `getSnapshot()` нужно дождаться до
  освобождения плеера.
- Player API не знает `profileId`, `mediaType`, `tmdbId`, `season`, `episode`,
  `deviceId`, `deviceName` и `dataEpoch`. Их добавляет слой интеграции
  (`services/watching.ts` или аналог) из контекста открытого материала.
  `eventId` для `history` генерирует слой интеграции, а не плеер.

Соответствие stores (ADR-039):
- `progress`: обновлять на `started`, `position`, `paused`, `ended` и
  `stopped` по LWW. `completed=true` только при `ended`; при `stopped` -
  `completed=false`. При `ended` `durationMs` обязателен и больше 0.
- `history`: append-only, поэтому запись создаётся один раз на сеанс - на
  терминальном событии `ended` или `stopped` (новый `eventId`,
  `startedAt = started.at`, `endedAt = terminal.at`, позиция, длительность,
  `completed` по правилу выше). `paused` и `position` обновляют только
  `progress` и не создают записи истории. При handoff без запуска плеера
  история создаётся по существующему правилу.

Проверки: последовательность `ready -> started -> position -> paused ->
ended`; `stopped` не ставит `completed=true`; seek сразу даёт `position`;
уход в фон даёт `paused`; закрытие без терминального события сохраняет
прогресс через `getSnapshot()`; `position` и `paused` не создают новых
записей `history`.

## Consequences

- Появляется собственный нативный код на Kotlin и Swift; его нужно
  сопровождать и покрывать проверками на устройствах.
- Android и iOS будут иметь разные наборы поддерживаемых кодеков и
  контейнеров. Модель capabilities обязательна: iOS-системные кодеки уже,
  чем Media3; для MKV/DTS/TrueHD и подобных случаев нужен явный fallback или
  сообщение о неподдерживаемом формате.
- Нет GPL-обязательств и нет зависимости от темпа релизов сторонней
  RN-обёртки. Media3 обновляется независимо от RN.
- Субтитры и UI контролов проектируются один раз на RN; нативные адаптеры
  отдают события, дорожки и ошибки. Для сложного стилевого рендеринга
  субтитров может понадобиться отдельное решение (нативные cues или overlay).
- Ориентация и полноэкранный режим видео - отдельное продуктовое решение; этот
  ADR не меняет контракт portrait-only из ADR-022.
- 2160player остаётся отдельным продуктом и источником идей; его код не
  копируется в OMP без отдельного решения по лицензии.

## Verification Plan (not executed)

До начала реализации плеера (Фаза 5 миграции RN, аудит §8) провести spike:

- Android, S21: открыть progressive HTTP и HLS с LAN TorrServer; проверить
  seek, паузу, resume, выбор аудиодорожки и субтитров, ошибки при обрыве
  сети, audio focus, освобождение ресурсов при закрытии экрана.
- iOS: повторить тот же сценарий при наличии macOS и устройства; иначе
  зафиксировать ограничение приёмки.
- Проверить, что Player API не протекает типами движка в UI и что
  capabilities корректно различают платформы.

Критерии прохождения spike (все обязательны для Android на S21):

- progressive HTTP и HLS с LAN TorrServer воспроизводятся;
- seek, пауза и resume работают без расхождения позиции;
- выбор аудиодорожки и внешних субтитров работает;
- обрыв сети даёт понятную ошибку, приложение не падает;
- audio focus и закрытие экрана корректно освобождают ресурсы, утечки
  памяти нет;
- Player API не пропускает типы движка в UI, capabilities различают
  платформы;
- замеры не блокируют JS-поток (без ANR и зависаний UI).

iOS-часть spike не блокирует Android, если нет macOS и устройства; это
ограничение приёмки, а не критерий провала.

## TLS и доверие к потокам (утверждён вариант A)

Сейчас проверка сертификата и fingerprint живёт в нативном модуле `OmpTls`.
Плеер на Media3 и AVPlayer использует собственный сетевой стек и не проходит
через `OmpTls`. Для LAN HTTP по ADR-032 это не важно. Для облачного
TorrServer по HTTPS с подтверждённым fingerprint это разрыв в защите.

Варианты:
- A (рекомендуется): адаптер на Android передаёт Media3 свой сетевой стек,
  который проверяет сертификат через существующий код `OmpTls` (pin по
  fingerprint); на iOS то же правило через `AVURLAsset` и делегат доверия.
  Требует проверки в spike.
- B (упрощение): в v1 плеер доверяет только системным сертификатам; LAN
  HTTP и облако с обычным HTTPS работают, самоподписанный или pinned
  сертификат для потока не поддерживается и даёт явную ошибку.

Владелец утвердил вариант A 2027-01-01. Выполнимость подтверждается в spike
на S21 до начала реализации.

## Объём v1 (утверждено 2027-01-01)

- Progressive `/stream` основной путь, HLS - fallback (по ADR-015/018).
- Фоновое аудио и PiP в v1 не входят; отдельная фаза после проверки на
  Android и iOS.
- Программного FFmpeg-декодера в v1 нет: системные декодеры и явная ошибка
  для неподдерживаемого формата (DTS/TrueHD и подобные).
- Ориентация: v1 сохраняет portrait-only (ADR-022); полноэкранный поворот -
  отдельное продуктовое решение.
- Субтитры: WebVTT, SubRip, TTML и базовые SSA/ASS через средства
  платформы; сложное оформление ASS и двойные субтитры в v1 не гарантируются.
- DRM, офлайн-загрузка и локальный движок TorrServer в мобильном клиенте в
  v1 не входят.

Пункты этого раздела утверждены владельцем 2027-01-01.

## Порядок работ и черновая оценка

1. Spike из раздела Verification Plan на Android (S21) - 1-2 дня.
2. Player API и выходные типы событий в `apps/mobile/src/platform/player/` и
   `07-Integrations/Player Integration.md` - 2-3 дня.
3. Android-адаптер Media3, view-компонент и интеграция с `progress`/`history`
   - 3-5 дней.
4. iOS-адаптер AVPlayer - 3-5 дней; приёмка только при наличии macOS и
   устройства.

Оценка черновая и уточняется после spike. Порядок утверждён: Android первым,
iOS после; iOS не блокирует сдачу Android.

## Утверждение и чек-лист

Владелец утвердил 2027-01-01:
1. Вариант A (Player API + свои адаптеры Media3 и AVPlayer) и отказ от
   2160player и react-native-video как основного движка.
2. Границы v1 из раздела «Объём v1».
3. Вариант TLS-доверия A из раздела «TLS и доверие к потокам».
4. Порядок работ: Android первым, iOS после.

Минимальный контракт событий `PlayerEvent`/`getSnapshot()` остаётся входом
для `Player Integration.md` и финализируется в спеке Player API до начала
реализации.

После утверждения (выполнено 2027-01-01):
- статус ADR - `approved`, запись добавлена в `Decision Log.md`;
- `07-Integrations/Player Integration.md` обновлён (убрана кандидатура
  2160player, зафиксированы выбор движка, границы v1 и TLS A);
- чек-лист в `15-Research/Media Player Candidates.md` закрыт фактами.

## Open Questions

- Полный состав остальных частей Player API и таксономия ошибок (уточняются
  по `07-Integrations/Player Integration.md`).
- Целесообразность программного FFmpeg-декодера после v1.
- Нужна ли полноэкранная ориентация в продукте.

## References

- Google Maven, `androidx.media3:media3-exoplayer` metadata (1.11.2,
  2026-12-21; 1.12.0-rc02 - RC):
  https://dl.google.com/dl/android/maven2/androidx/media3/media3-exoplayer/maven-metadata.xml
- Media3 POM (Apache-2.0) and release notes:
  https://dl.google.com/dl/android/maven2/androidx/media3/media3-exoplayer/1.11.2/media3-exoplayer-1.11.2.pom ,
  https://github.com/androidx/media/blob/main/RELEASENOTES.md
- Media3 supported formats:
  https://developer.android.com/media/media3/exoplayer/supported-formats
- react-native-video npm 6.20.0 and GitHub release v6.20.0 / v7.0.0-rc.0:
  https://www.npmjs.com/package/react-native-video ,
  https://github.com/TheWidlarzGroup/react-native-video/releases/tag/v6.20.0 ,
  https://github.com/TheWidlarzGroup/react-native-video/releases/tag/v7.0.0-rc.0
- react-native-video README (Maintained / Old + New Architecture):
  https://github.com/TheWidlarzGroup/react-native-video/blob/v6.20.0/README.md
- 2160player repository, release v0.2.26 and embedding guide:
  https://github.com/spacesarmat/2160player ,
  https://github.com/spacesarmat/2160player/blob/main/docs/EMBEDDING.md ,
  https://github.com/spacesarmat/2160player/blob/main/docs/API.md

## Related Documents

- ADR-015 (TorrServer Integration Mode), ADR-018 (TorrServer Discovery and
  Local Engine), ADR-022 (Mobile Stack React Native), ADR-032 (LAN Plaintext
  Transport), ADR-033 (TorrServer LAN Discovery Bridge).
- ADR-039 (Watchlist and History Contract Extensions, approved 2026-12-30) -
  контракт `history`/`progress`, куда пишутся события Player API.
- `07-Integrations/Player Integration.md`,
  `01-Project/Mobile Watchlist and New Releases Specification.md`,
  `15-Research/Media Player Candidates.md`,
  `docs/architecture/react-native-migration-audit.md` §9.4.
