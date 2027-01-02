---
type: integration-spec
status: approved
date: 2027-01-01
tags: [player]
---

# Player Integration

Создать общий Player API, чтобы UI и сценарии не зависели от движка.

Контракт Player API - единственная точка входа для UI: экраны не импортируют классы движка.

Выбор движка утверждён в [[11-ADR/ADR-038 Player Engine and Player API|ADR-038]] (approved 2027-01-01):

Android: собственный нативный адаптер на Media3/ExoPlayer (стабильная ветка 1.11.x; версия фиксируется в новом `apps/mobile/android/gradle/libs.versions.toml`, который создаётся при реализации).

iOS: собственный Swift-модуль на AVPlayer/AVFoundation (ADR-022).

2160player и react-native-video как основной движок не используются.

Общие contracts должны описывать playback state, media source, tracks, subtitles, seek, volume, errors, capabilities и lifecycle. Возможности зависят от движка и платформы.

Границы v1: progressive `/stream` основным путём, HLS - fallback; выбор аудиодорожки и субтитров, seek, resume, буферизация, ошибки, audio focus и lifecycle; без DRM, фонового аудио, PiP, программного FFmpeg-декодера и офлайн-загрузки; portrait-only. TLS-доверие - вариант A: на Android Media3 проверяет сертификат через существующий код `OmpTls` (pin по fingerprint), на iOS - через `AVURLAsset` и делегат доверия.

Для `progress` и `history` по ADR-039 Player API отдаёт события `ready`, `started`, `paused`, `position`, `ended`, `stopped` и `getSnapshot()`; `progress` обновляется на событиях `started`, `position`, `paused`, `ended`, `stopped` (без `ready`, у него нет `positionMs`), `history` - один раз на сеанс на `ended`/`stopped` (append-only). Player API не знает `profileId`/`tmdbId`/`deviceId`: их добавляет слой интеграции. Минимальный контракт событий описан в ADR-038; полный контракт Player API финализируется в этой спеке до начала реализации.

## 1. Полный контракт Player API (финализировано 2027-01-01)

Статус: контракт зафиксирован до начала реализации (требование ADR-038). Код в `apps/mobile/src/platform/player/` - spike-обёртка (`types.ts`, `index.ts`) и тесты контракта на фейковом движке; нативные адаптеры (Media3, AVPlayer) ещё не реализованы.

Типы движка (Media3/ExoPlayer, AVPlayer) не входят в контракт и не пересекают границу Player API. Все размеры и позиции - миллисекунды, время событий `at` - epoch ms клиента.

```ts
type PlayerState = 'idle' | 'loading' | 'ready' | 'playing' | 'paused' | 'ended' | 'error';

type PlayerErrorCode =
  | 'source_invalid'
  | 'source_not_found'
  | 'network_unavailable'
  | 'http_error'
  | 'tls_certificate_invalid'
  | 'tls_pin_mismatch'
  | 'unsupported_format'
  | 'decode_failed'
  | 'source_error'
  | 'internal_error';

interface PlayerError {
  code: PlayerErrorCode;
  message: string; // диагностика для логов, не для показа пользователю
}

interface PlayerCapabilities {
  platform: 'android' | 'ios' | 'unknown';
  progressiveHttp: boolean;
  hls: boolean;
  audioTrackSelection: boolean;
  externalSubtitles: boolean;
  embeddedSubtitles: boolean;
  drm: boolean;
  backgroundAudio: boolean;
  pictureInPicture: boolean;
}

interface PlayerSubtitle {
  url: string;
  label: string;
  language: string;
  mimeType: string;
}

interface PlayerSource {
  url: string;
  kind?: 'progressive' | 'hls'; // по умолчанию 'progressive'
  headers?: Array<{ name: string; value: string }>;
  tls?: { mode: 'validated' | 'pinned'; fingerprint?: string };
  subtitles?: PlayerSubtitle[];
  startPositionMs?: number; // resume; 0 по умолчанию
}

interface PlayerTrack {
  id: string;
  kind: 'audio' | 'text';
  label: string;
  language?: string;
  selected: boolean;
}

interface PlayerSnapshot {
  state: PlayerState;
  positionMs: number;
  durationMs: number | null;
  error?: PlayerError; // только при state = 'error'
}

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
      reason: 'user' | 'close' | 'switch' | 'error';
      error?: PlayerError };

interface Player {
  getCapabilities(): Promise<PlayerCapabilities>;
  getSnapshot(): Promise<PlayerSnapshot>;
  getTracks(): Promise<PlayerTrack[]>;
  setSource(source: PlayerSource): Promise<void>;
  play(): void;
  pause(): void;
  seekTo(positionMs: number): void;
  setVolume(volume: number): void; // 0..1, 1 по умолчанию
  selectAudioTrack(trackId: string): void;
  selectTextTrack(trackId: string | null): void; // null - субтитры выключены
  stop(reason?: 'user' | 'close' | 'switch' | 'error'): void;
  onEvent(listener: (event: PlayerEvent) => void): () => void;
  destroy(): void;
}
```

## 2. Состояния

`idle` - плеер создан или освобождён, источника нет, `positionMs = 0`.
`loading` - источник задан, идёт открытие и буферизация, длительность может быть `null`.
`ready` - источник открыт, кадр готов, воспроизведение ещё не идёт (или стоит после паузы не по вине пользователя).
`playing` - воспроизведение идёт.
`paused` - воспроизведение остановлено пользователем, уходом в фон или потерей audio focus.
`ended` - естественный конец потока.
`error` - воспроизведение остановлено ошибкой; в snapshot есть `error`.

Допустимые переходы:

| Из | В | Условие |
|---|---|---|
| `idle` | `loading` | `setSource()` |
| `loading` | `ready` | источник открыт, длительность может быть неизвестна |
| `loading` | `error` | ошибка открытия |
| `ready` | `playing` | автозапуск после `setSource()` или `play()` |
| `loading` | `paused` | `pause()` или уход в фон во время загрузки; после `ready` остаётся `paused` |
| `playing` | `paused` | `pause()`, фон, потеря audio focus |
| `paused` | `playing` | `play()` или возврат audio focus |
| `playing` | `ready` | буферизация посреди воспроизведения (позиция сохраняется) |
| `playing` | `ended` | конец потока |
| `playing`, `paused`, `ready`, `loading` | `error` | ошибка |
| любой, кроме `idle` | `idle` | `stop()` или `destroy()`; перед переходом отправляется терминальное событие |

`setSource()` во время активного сеанса сначала завершает старый сеанс событием `stopped` с `reason: 'switch'`, затем начинает новый сеанс. У каждого сеанса свой `sessionId`.

## 3. Источник

- `url` - абсолютный URL потока TorrServer. Progressive: `/stream?link=...&index=...`; HLS: `/gst/<hash>/master.m3u8?index=...`. Построение URL - задача слоя интеграции, не плеера.
- `kind` - `'progressive'` (основной путь) или `'hls'` (fallback). Если `kind` не задан, используется `'progressive'`. Если выбранный `kind` не поддерживается (`capabilities`), `setSource()` завершается ошибкой `unsupported_format`.
- `headers` - дополнительные HTTP-заголовки запроса.
- `tls` - вариант A: `validated` - проверка системным хранилищем; `pinned` - проверка SHA-256 SPKI fingerprint листового сертификата через существующий код `OmpTls`; без fingerprint `pinned` даёт `source_invalid`. Для LAN HTTP `tls` не задаётся.
- `subtitles` - внешние субтитры (см. раздел 5).
- `startPositionMs` - позиция, с которой начать воспроизведение (resume из `progress`). Значение меньше 0 приводится к 0; если длительность уже известна и значение больше неё, приводится к концу. Первое событие `started` несёт фактическую позицию старта.

## 4. Дорожки

- `getTracks()` возвращает аудио- и текстовые дорожки: встроенные дорожки потока (включая внешние субтитры, добавленные через `source.subtitles`) и `selected`.
- `id` - непрозрачная строка, которую задаёт адаптер; UI не разбирает её и не строит по ней предположений.
- `selectAudioTrack(trackId)` переключает аудиодорожку во время воспроизведения без остановки сеанса; позиция сохраняется. Неизвестный `trackId` игнорируется.
- `selectTextTrack(trackId)` включает текстовую дорожку, `null` выключает субтитры. Неизвестный `trackId` игнорируется.
- Если `capabilities.audioTrackSelection = false` или `capabilities.externalSubtitles = false` / `embeddedSubtitles = false`, соответствующий вызов игнорируется; UI скрывает элемент управления по `capabilities`.
- Смена дорожки не создаёт терминальное событие и не меняет `sessionId`.

## 5. Субтитры

- Внешние субтитры передаются в `PlayerSource.subtitles`: `url`, `label`, `language` (тег языка), `mimeType` (например `application/x-subrip`, `text/vtt`). Плеер не скачивает субтитры сам: загрузка файла - задача слоя интеграции.
- Встроенные субтитры потока приходят как дорожки `kind: 'text'` из `getTracks()`.
- v1 гарантирует WebVTT, SubRip, TTML и базовые SSA/ASS средствами платформы (`capabilities`). Сложное оформление ASS, шрифты и двойные субтитры в v1 не гарантируются.
- Отрисовка субтитров - слой UI на RN (оверлей), нативный адаптер отдаёт только список дорожек и выбор; тексты cue в v1 в контракт не входят.
- При `setSource()` субтитры по умолчанию выключены, пока слой интеграции или пользователь не выберет дорожку.

## 6. Seek

- `seekTo(positionMs)` - позиция в миллисекундах; значение меньше 0 приводится к 0, больше длительности (если она известна) - к длительности. Вызов в `idle` или `error` игнорируется.
- После завершения seek плеер сразу отправляет событие `position` с новой позицией (в том числе на паузе).
- Seek во время `loading` запоминается и применяется после открытия источника; первое `started` несёт позицию после seek.
- Seek во время `playing` не останавливает сеанс и не меняет `sessionId`.

## 7. Громкость

- `setVolume(volume)` - громкость самого плеера от 0 до 1 (1 по умолчанию); значения вне диапазона приводятся к ближайшей границе. Громкость не связана с системной громкостью и не меняет audio focus.
- Громкость живёт в рамках плеера и не сбрасывается при `setSource()`; `destroy()` возвращает значение по умолчанию.
- Системный звук и audio focus - отдельные механизмы ОС; плеер только сообщает потерю focus событием `paused` с `reason: 'audio-focus'`.

## 8. Ошибки

Ошибка всегда заканчивает сеанс: адаптер переводит плеер в `state = 'error'`, сохраняет `error` в snapshot и отправляет терминальное событие `stopped` с `reason: 'error'` и тем же `error`. Повторных терминальных событий у сеанса нет. После ошибки допустимы `setSource()` (новый сеанс) и `stop()`/`destroy()` (переход в `idle`).

| Код | Смысл | Когда возникает | Действие UI / восстановление |
|---|---|---|---|
| `source_invalid` | Некорректный источник | пустой или невалидный URL, неизвестный `kind`, `tls.mode = 'pinned'` без fingerprint | Не повторять; показать ошибку источника |
| `source_not_found` | Источник не найден | HTTP 404/410 от TorrServer, файла нет в раздаче | Не повторять; предложить другой источник |
| `network_unavailable` | Нет связи с источником | не удалось подключиться, соединение оборвалось, истёк таймаут | Можно повторить `setSource()`; проверить LAN и TorrServer |
| `http_error` | Ошибка HTTP | прочие ответы 4xx/5xx | Повтор с ограничением; показать код ответа |
| `tls_certificate_invalid` | Сертификат не прошёл проверку | `tls.mode = 'validated'`, самоподписанный или чужой сертификат | Не повторять; показать ошибку доверия |
| `tls_pin_mismatch` | Fingerprint не совпал | `tls.mode = 'pinned'`, отпечаток сертификата не равен ожидаемому | Не повторять; показать ошибку доверия |
| `unsupported_format` | Формат не поддержан | контейнер, кодек или вид потока недоступен на платформе (например, DTS/TrueHD без системного декодера) | Для progressive допустим один fallback на HLS; иначе показать ошибку формата |
| `decode_failed` | Ошибка декодера | декодер упал на инициализации или во время воспроизведения | Для progressive допустим один fallback на HLS; иначе показать ошибку |
| `source_error` | Ошибка чтения потока | разбор манифеста, некорректные данные, прочие IO-ошибки источника | Один повтор; затем показать ошибку |
| `internal_error` | Внутренняя ошибка адаптера | непредвиденное исключение адаптера или плеера | Сообщить об ошибке; новый сеанс |

`message` - техническая строка для логов и отчётов, не для показа пользователю. Пользовательские тексты строятся в UI по коду ошибки. Маппинг кодов на коды движка (например, `ERROR_CODE_IO_NETWORK_CONNECTION_FAILED` у Media3) и на ошибки AVPlayer фиксируется в каждом адаптере и проверяется тестами контракта; нераспознанные ошибки движка дают `internal_error` или `source_error`.

## 9. Capabilities

`getCapabilities()` возвращает возможности текущей платформы и движка. UI не угадывает их и не импортирует типы движка.

| Поле | Смысл | v1 Android (Media3) | v1 iOS (AVPlayer) |
|---|---|---|---|
| `platform` | Платформа | `android` | `ios` |
| `progressiveHttp` | Progressive HTTP/HTTPS | `true` | `true` |
| `hls` | HLS | `true` | `true` |
| `audioTrackSelection` | Выбор аудиодорожки | `true` | по факту проверки на устройстве |
| `externalSubtitles` | Внешние субтитры | `true` | по факту проверки на устройстве |
| `embeddedSubtitles` | Встроенные субтитры | `true` | по факту проверки на устройстве |
| `drm` | DRM | `false` | `false` |
| `backgroundAudio` | Фоновое аудио | `false` | `false` |
| `pictureInPicture` | PiP | `false` | `false` |

Различия платформ отражаются в `capabilities`, а не маскируются. Если возможность равна `false`, соответствующий метод контракта игнорируется.

## 10. Lifecycle

1. `createPlayer()` - состояние `idle`, ресурсы движка ещё не выделены (или выделяются при `setSource()`).
2. `setSource(source)` - создаёт новый `sessionId`, завершает прошлый активный сеанс событием `stopped` (`reason: 'switch'`), переходит в `loading`, запускает автозапуск воспроизведения.
3. События сеанса: `ready` (один раз), `started` (первый старт и каждый resume), `position` (во время воспроизведения не реже раза в 10 секунд и сразу после seek), `paused` (пользователь, фон, audio focus). У сеанса не более одного терминального события: `ended` или `stopped`.
4. `ended` - только естественный конец воспроизведения, `durationMs` больше 0. Закрытие экрана, смена источника, остановка пользователем и ошибка дают `stopped` с `reason` `close`, `switch`, `user` или `error`; `ended` при этом не отправляется.
5. Уход приложения в фон во время `playing` или `loading` вызывает паузу: плеер отправляет `paused` с `reason: 'background'` (один раз на переход) и не продолжает воспроизведение в фоне. `play()` в фоне игнорируется.
6. Потеря audio focus во время `playing` вызывает `paused` с `reason: 'audio-focus'`. Возврат focus сам по себе не запускает воспроизведение: нужно `play()` от пользователя.
7. `stop(reason)` завершает текущий сеанс: отправляет `paused` (если играло) и терминальное событие с последней позицией, затем освобождает ресурсы движка и переходит в `idle`. Поздние события старого сеанса отбрасываются. `stop()` отменяет незавершённый `setSource()`.
8. `destroy()` - финальная очистка: отправляет `stopped` с `reason: 'close'`, снимает слушатели, останавливает таймеры, освобождает ресурсы движка. После `destroy()` вызовы методов игнорируются, кроме `onEvent`, который возвращает пустую функцию отписки.
9. Перед освобождением ресурсов плеер отправляет `paused` или терминальное событие с последней позицией. Если экран закрывается без терминального события, слой интеграции берёт `getSnapshot()` (асинхронный) и сохраняет прогресс до освобождения плеера.
10. Player API не знает `profileId`, `mediaType`, `tmdbId`, `season`, `episode`, `deviceId`, `deviceName` и `dataEpoch`; их добавляет слой интеграции (`services/watching.ts` или аналог). `eventId` для `history` генерирует слой интеграции.

## 11. Связь с progress и history (ADR-039)

- `progress`: обновляется на `started`, `position`, `paused`, `ended`, `stopped` по LWW. `completed = true` только при `ended`; при `stopped` - `completed = false`. При `ended` `durationMs` обязателен и больше 0.
- `history`: append-only, одна запись на сеанс на терминальном событии `ended` или `stopped`: новый `eventId`, `startedAt = started.at` (если в сеансе не было событий `started` - сессия завершилась до старта воспроизведения, например ошибка открытия или `stop()` в `loading` - `startedAt = terminal.at`), `endedAt = terminal.at`, позиция, длительность, `completed` по правилу выше. `paused` и `position` обновляют только `progress` и не создают записей `history`.
- При handoff без запуска плеера история создаётся по существующему правилу.

## 12. Проверки контракта

Проверки выполняются тестами контракта на фейковом движке (TS) и повторяются для каждого нативного адаптера:

- `ready -> started -> position -> paused -> ended`; `ended` один раз, `durationMs > 0`.
- `stopped` с любым `reason` не ставит `completed = true` и не создаёт `ended`.
- `setSource()` во время активного сеанса даёт ровно один `stopped(switch)` старого сеанса и новый `sessionId`.
- Seek сразу даёт `position` с новой позицией; seek в `loading` применяется к первому `started`.
- Уход в фон даёт один `paused(background)`; `play()` в фоне игнорируется.
- Потеря audio focus даёт `paused(audio-focus)`; возврат focus не запускает воспроизведение.
- Закрытие без терминального события сохраняет прогресс через `getSnapshot()`.
- `position` и `paused` не создают новых записей `history`.
- Ошибка даёт `state = 'error'`, один `stopped(error)` с тем же `error` и код из таблицы раздела 8.
- `stop()` во время незавершённого `setSource()` не запускает старый сеанс.
- `destroy()` из слушателя событий не даёт повторных терминальных событий.
- Типы движка не входят в публичные типы Player API (проверка импортов в `apps/mobile/src/platform/player/types.ts`).
