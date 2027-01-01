# ТЗ: Локальное распознавание речи TinyASR в мобильном клиенте (Android first)

- status: approved (2026-12-31)
- date: 2026-12-31
- approved: 2026-12-31, ADR-040 и пороги Phase 0 утверждены владельцем
- scope: `apps/mobile` (Android phone; iOS - интерфейс и future-адаптер)
- related: ADR-022 (Mobile Stack React Native), ADR-023 (Mobile User Data Storage), ADR-025 (Rust Core Stack), ADR-026 (Mobile FFI Contour), ADR-032 (LAN Plaintext Transport for Self-Hosted Backend), ADR-038 (Player Engine and Player API, draft), `07-Integrations/Player Integration.md`, `docs/superpowers/specs/2026-12-28-mobile-parsers-search-design.md`, `08-Security/Security Principles.md`
- sources verified: 2026-12-31, upstream `dkaraush/tinyasr` commit `c2e03f26442ab2e4b9e14c3919a85eede2f86d84` (main), HuggingFace `TelegramMessenger/TinyASR`, GitHub issues upstream, локальный код `apps/mobile` и `core/rust`

## 1. Назначение

Добавить в мобильное приложение OMP локальный голосовой ввод в поля поиска. Пользователь нажимает кнопку микрофона, произносит запрос, а приложение вставляет распознанный текст в поле поиска. Звук не покидает устройство и не отправляется в backend или сторонний сервис.

Основные сценарии MVP:

1. Поиск по каталогу: bottom-sheet «Поиск» / «Поиск и фильтры» в `CatalogScreen.tsx`, поле «Название».
2. Поиск раздач: форма «Поиск раздач» в `TorrServerScreen.tsx`.

Оба сценария используют один общий слой голосового ввода. Кнопка микрофона не запускает поиск автоматически: она заполняет поле, а пользователь нажимает «Найти».

## 2. Goals / Non-goals / Anti-goals

**Goals:**

- Работающий на устройстве голосовой ввод для русского и английского языков (основной пакет `en-ru-uk`).
- Нулевая зависимость от облачного ASR, Google Play Services, сетевого API и backend во время распознавания.
- Один общий контракт для UI, JS и нативного слоя; Android Phone - первая целевая платформа.
- Понятное поведение при отказе в разрешении на микрофон, отсутствии/повреждении модели, тишине и ошибках.
- Минимизация данных: нет сохранения аудио, нет логирования распознанного текста.

**Non-goals MVP:**

- Субтитры и live-captions к видео, синхронизация с плеером, перевод, диаризация, команды голосом, TTS.
- Длинная диктовка и заметки; только короткий поисковый запрос.
- Android TV, Tizen, webOS, desktop.
- Нативная реализация iOS в MVP; iOS получает только общий JS-интерфейс и documented future adapter.
- Обучение или fine-tuning моделей, собственный backend для ASR.

**Anti-goals:**

- Не отправлять аудио или текст в сеть для распознавания.
- Не запрашивать `RECORD_AUDIO` при запуске приложения или без действия пользователя.
- Не включать в APK все 38 языковых пакетов и не скачивать модели с HuggingFace напрямую в production без checksum и решения владельца.
- Не логировать текст запроса, аудио и пути пользовательских файлов в logcat/аналитику.

## 3. Проверенные факты по TinyASR (2026-12-31)

| Параметр | Факт | Источник |
|---|---|---|
| Репозиторий | `https://github.com/dkaraush/tinyasr`, ветка `main`, commit `c2e03f26442ab2e4b9e14c3919a85eede2f86d84`, создан 2026-11-09, последний push 2026-12-29 | GitHub API |
| Релизы/теги | Тегов и GitHub Releases нет; воспроизводимость обеспечивается только pin commit | GitHub API |
| Лицензия | Apache License 2.0; модели в `models/` также под Apache 2.0. 2026-12-29 лицензия изменена с GPL-v3 на Apache 2.0 (commit `ded454fb883c967cbb970a866170ada4b7f85fc9`) | `LICENSE`, README, commits |
| Данные и VAD | Модели обучены в основном на YODAS v3 (ESPnet, CC BY 3.0); Silero VAD - MIT; нужны attribution и тексты лицензий | README, LICENSE |
| Языки и модели | 38 runtime-пакетов `models/*.tzf.gz` для 75 языков; размеры пакетов 28.7-39.7 MiB; основной `en-ru-uk.tzf.gz` = 33 400 935 байт; `silero_vad.onnx.gz` = 1 936 861 байт; `tinylid.bin.gz` = 3 878 012 байт; `tinypar.tpar.gz` = 714 848 байт | GitHub `models/`, README |
| Сборка | Rust 2024, `cargo build --release --features c-api`; `crate-type = ["rlib", "staticlib"]`; заголовки `include/tinyasr.h`, `include/tinylid.h` | `Cargo.toml`, README, headers |
| Формат моделей | Репозиторий поставляет gzip-файлы; C API `tinyasr_load`/`tinyasr_load_file` принимает распакованные `.tzf` и `silero_vad.onnx` | `tinyasr.h`, `web/index.html` |
| API версии | `tinyasr_version()` = 10; один язык на распознавание; список языков и `NULL` запрещены, язык выбирает вызывающий код или `tinylid` | `tinyasr.h` |
| Аудио | Mono float, 16 kHz, диапазон [-1, 1]; объект session/file не потокобезопасен; модели можно использовать несколькими сессиями | `tinyasr.h` |
| Режимы | Live streaming session: `commit`, `partial`, `eou`; файловый режим `tinyasr_file_*`: полный контекст, ограниченное окно ~2-3 MiB RAM, прогресс и позиция | `tinyasr.h` |
| Потоки | `tinyasr_set_threads`/`tinyasr_set_parallel_for`; в header есть пример Android pinning к big cores через `sched_setaffinity` и `/sys/devices/system/cpu/cpu*/cpu_capacity` | `tinyasr.h` |
| Заявленная производительность | README: ~48x realtime на Samsung Galaxy Z Fold7, ~155x на Apple Silicon M5 Pro (4 threads), ~65x на single-threaded WASM (M5 Pro); ~120 MiB RAM на модель. Это benchmark автора в full-context second-pass (`beam=4`), не измерение OMP | README |
| Таблицы качества | README и `benchmark.html` приводят WER/CER по FLEURS и Common Voice 17 для разных моделей и режимов; использовать как ориентир, не как гарантию для OMP | README, benchmark |
| Открытые риски upstream | Нет релизов; открыты issues #165 (короткие фразы иногда пустые на `en-ru-uk`/`ru`), #127 (live-сессия может бесконечно расти по памяти и времени при речи без слов), #162 (низкая точность live-текста Zapformer, есть предложенный фикс), #85 (RU/EN code-switching и шум); PR #164 предлагает защиту C ABI через `catch_unwind` | GitHub issues на 2026-12-31 |

Важно: `en-ru-uk` - это один пакет с тремя языками, но `tinyasr` не принимает список языков. На каждую сессию передаётся ровно один код языка (`ru`, `en`, `uk`).

## 4. Требования к функциональности

### 4.1. Пользовательский сценарий

1. Пользователь открывает поле поиска в «Каталоге» или «Поиске раздач».
2. Нажимает кнопку микрофона.
3. При первом использовании Android запрашивает разрешение `RECORD_AUDIO`. Без разрешения запись не начинается.
4. Приложение показывает состояние:
   - «Загрузка модели...» при первом запуске или после выгрузки;
   - «Слушаю...» с таймером/индикацией и промежуточным текстом, если он доступен;
   - «Обработка...» после остановки;
   - итоговый текст в поле ввода.
5. Пользователь может остановить запись кнопкой «Стоп» или дождаться автоостановки по end-of-turn/тишине. Кнопка «Отмена» закрывает запись и не меняет поле.
6. После получения текста приложение подставляет его в поле поиска. Автопоиск не запускается.
7. Если текст пустой, запись слишком короткая или произошла ошибка, показать понятное сообщение и оставить прежнее значение поля.

### 4.2. Ограничения и поведение

- Максимальная длительность одной записи: 30 секунд (жёсткий предел в нативном слое). После лимита запись останавливается и запускается финализация.
- Минимальная длительность: 0.3 секунды; более короткая запись завершается ошибкой `NO_SPEECH`.
- Язык MVP: `ru` или `en` по текущей локали приложения; в `apps/mobile/src/i18n/i18n.ts` сейчас `DEFAULT_LANGUAGE = 'ru'`, а переключателя языка в приложении ещё нет, поэтому фактически до появления настройки используется `ru`. При добавлении других локалей передавать в native её код; для неподдерживаемой локали кнопка микрофона отключена с подсказкой.
- Автоопределение языка через `tinylid` не входит в MVP; модель `en-ru-uk` уже содержит `uk`, добавление украинского/автоопределения - отдельная фаза.
- При уходе экрана в фон, сворачивании приложения, блокировке экрана или нажатии «Назад» запись немедленно отменяется, `AudioRecord` останавливается, PCM не сохраняется.
- Одновременно разрешена только одна активная запись. Повторное нажатие во время загрузки/записи не создаёт вторую сессию.
- Аудио находится только в памяти на время сессии. Постоянные файлы аудио не создаются.
- Распознанный текст не пишется в logcat, аналитику или crash-отчёт; логируются только код ошибки и стадия.

## 5. Архитектура интеграции

### 5.1. Слои

```text
UI (CatalogScreen, TorrServerScreen)
  -> apps/mobile/src/services/voiceSearch.ts (state machine, permission, model state)
  -> apps/mobile/src/platform/asr.ts (VoiceInput adapter, normalizes native events)
  -> apps/mobile/src/platform/torrent-engine/NativeOmpAsr.ts (Codegen spec)
  -> OmpAsrModule.kt (TurboModule, AudioRecord, worker thread)
  -> libomp_asr.so (JNI shim) -> libtinyasr.a (C API v10)
```

Почему Codegen spec лежит в `src/platform/torrent-engine`: в `apps/mobile/package.json` `codegenConfig.jsSrcsDir` сейчас равен `src/platform/torrent-engine`, а Codegen принимает только файлы `Native*.ts`. Размещение `NativeOmpAsr.ts` там не меняет конфиг Codegen и соответствует существующим `NativeOmpNsd.ts`, `NativeOmpTls.ts`, `NativeOmpWifi.ts`. Если владелец захочет перенести все specs в `src/platform`, это отдельная задача с проверкой навигации и сборки.

### 5.2. Нативная часть (Android)

- `core/rust/vendor/tinyasr` или иной pin-каталог: исходники TinyASR на commit `c2e03f26442ab2e4b9e14c3919a85eede2f86d84`, только `Cargo.toml`, `src/**`, `include/**`, `LICENSE`, `README.md`. Модели, checkpoints и benchmark-файлы в репозиторий не копируются. Нужен файл происхождения с URL, commit и датой.
- Альтернатива - Cargo git dependency - не рекомендуется: репозиторий upstream вместе с моделями занимает около 2 ГБ (GitHub API `size` = 2023610 КБ), это утяжеляет CI и клон. Решение фиксируется в ADR/плане реализации.
- Сборка `libtinyasr.a`: `cargo build --release --features c-api --target aarch64-linux-android` с NDK `28.2.13676358` (совпадает с `ndkVersion` проекта), API 24, аналогично `core/rust/build-android-ffi.ps1`. Нужен отдельный воспроизводимый скрипт, например `core/rust/build-android-asr.ps1`.
- JNI-обёртка: небольшой C/C++ shim `libomp_asr.so`, который вызывает C API TinyASR и предоставляет Kotlin методы. JNA для аудиопотока не использовать: на каждом 20-40 мс чанке нужен минимум копий и предсказуемая задержка; JNA уже есть в проекте для UniFFI-контура, но здесь он не даёт преимуществ. Итоговый `libomp_asr.so` и `libtinyasr.a` - build artifacts, не коммитятся; `.gitignore` уже исключает `jniLibs` `.so`.
- `OmpAsrModule.kt`:
  - наследует сгенерированный `NativeOmpAsrSpec`;
  - при `start` проверяет `RECORD_AUDIO`, открывает `AudioRecord` (16 kHz, mono, PCM16; источник проверить в spike: `VOICE_RECOGNITION` против `MIC`);
  - читает PCM в отдельном worker thread, конвертирует PCM16 -> float [-1, 1], режет на чанки 20-40 мс;
  - загружает модель через `tinyasr_load_file` (потоковое чтение тензоров, без удержания сырого буфера в RAM) и VAD через `silero_vad.onnx`;
  - выполняет `tinyasr_set_threads` после pinning worker thread к big cores по рекомендации `tinyasr.h`; все вызовы одной сессии идут на одном worker thread;
  - для live-части вызывает `tinyasr_session_new`/`tinyasr_session_push`/`tinyasr_session_finish`, парсит JSON-события и отправляет их в JS;
  - для финального текста рекомендуется второй проход по сохранённому PCM через `tinyasr_file_*` с `beam=4`: живые `partial` дают отзывчивость, финальный полный контекст даёт точность; PCM хранится только в памяти (30 секунд = ~1.92 МБ float32);
  - при `stop` возвращает итоговый текст и длительность; при `cancel`/ошибке/фоне освобождает `AudioRecord`, sessions/files и при необходимости выгружает модель;
  - сериализует вызовы и защищает от повторного `start`; generation counter отбрасывает события старой сессии.
- Регистрация: `OmpAsrPackage` добавить в `MainApplication.kt` рядом с `OmpNsdPackage`, `OmpTlsPackage`, `OmpWifiPackage`.
- `AndroidManifest.xml`: добавить `<uses-permission android:name="android.permission.RECORD_AUDIO" />`. Разрешение запрашивается только из JS-обёртки при нажатии микрофона (`PermissionsAndroid.request`), нативный слой проверяет его повторно и fail-closed.
- ProGuard/R8: в `apps/mobile/android/app/build.gradle` сейчас `enableProguardInReleaseBuilds = false`; проверить release-сборку. Если R8/minify будет включён, сохранить JNI-классы и методы shim правилами keep.

### 5.3. Контракт TurboModule `NativeOmpAsr`

Примерный Codegen-совместимый контракт (точные типы уточняются на этапе реализации; события - через `CodegenTypes.EventEmitter`, как в `NativeOmpNsd.ts`):

```ts
export interface AsrOptions {
  language: string;        // ровно один код: "ru" или "en" в MVP
  maxDurationMs?: number;  // по умолчанию 30000, жёсткий предел в native
  beam?: number;           // для финального прохода, по умолчанию 4
}

export interface AsrStartResult {
  sessionId: string;
}

export interface AsrTranscript {
  text: string;
  language: string;
  durationMs: number;
}

export interface AsrEvent {
  sessionId: string;
  type: string;            // state | partial | commit | error
  text?: string;
  state?: string;          // loading | listening | stopping
  code?: string;
  progress?: number;
}

export interface Spec extends TurboModule {
  prepare(options: { language: string }): Promise<void>;
  start(options: AsrOptions): Promise<AsrStartResult>;
  stop(sessionId: string): Promise<AsrTranscript>;
  cancel(sessionId: string): Promise<void>;
  release(): Promise<void>;
  onAsrEvent?: CodegenTypes.EventEmitter<AsrEvent>;
}
```

Коды ошибок: `NATIVE_UNAVAILABLE`, `PERMISSION_DENIED`, `MODEL_MISSING`, `MODEL_CORRUPT`, `MODEL_LOAD_FAILED`, `AUDIO_INIT_FAILED`, `BUSY`, `UNSUPPORTED_LANGUAGE`, `NO_SPEECH`, `EMPTY_RESULT`, `MAX_DURATION`, `ABORTED`, `INTERNAL`. UI показывает локализованное сообщение по коду; сырой текст ошибки upstream не показывается пользователю и не логируется с аудиоданными.

### 5.4. JS-слой и UI

- `apps/mobile/src/services/voiceSearch.ts`: чистая state machine (`idle`, `checking`, `permission`, `loading`, `listening`, `stopping`, `error`), управление таймаутом, отменой, защита от гонок, нормализация текста (trim, схлопывание пробелов, ограничение длины поля). Покрывается unit-тестами с fake native module.
- `apps/mobile/src/platform/asr.ts`: обёртка над `NativeOmpAsr`, запрос `PermissionsAndroid`, подписка/отписка на события, mapping ошибок. При отсутствии модуля или модели возвращает `NATIVE_UNAVAILABLE`/`MODEL_MISSING`, не падает.
- `apps/mobile/src/ui/VoiceInputButton.tsx`: кнопка микрофона с состояниями idle/listening/busy/disabled, `accessibilityRole`, `accessibilityLabel` и локализованными строками в `apps/mobile/src/i18n/catalog.ts` (ru/en, parity test).
- `CatalogScreen.tsx`: кнопка в строке поля «Название» в bottom-sheet; итог подставляется в `searchDraft`, без автозапуска `onSearchApply`.
- `TorrServerScreen.tsx`: кнопка в форме «Поиск раздач»; итог подставляется в `searchQuery`, без автозапуска поиска.
- Уход экрана/модалки в фон вызывает `cancel`; компонент отписывается от событий при unmount.

## 6. Модели и их поставка

### 6.1. Состав MVP

- ASR: `en-ru-uk.tzf.gz` (33 400 935 байт gz), языки `en`, `ru`, `uk`.
- VAD: `silero_vad.onnx.gz` (1 936 861 байт gz), обязателен для `tinyasr_load*`.
- `tinylid.bin.gz` (3 878 012 байт) и `tinypar.tpar.gz` (714 848 байт) в MVP не обязательны: `tinylid` нужен для автоопределения языка, `tinypar` - для абзацев длинного текста. Решение об их включении - фаза 2.
- Итого обязательный gzip-объём MVP: около 35.3 МБ. Точный объём после распаковки и SHA-256 зафиксировать в spike (в README указаны только gzip-размеры; распакованный размер не выдумывать).

### 6.2. Варианты поставки (нужно решение владельца)

**Вариант A - включить модель в APK как asset (рекомендуется для MVP).**

- Плюсы: работает сразу после установки, offline-first, нет загрузки с внешнего сайта, проще приватность и воспроизводимость.
- Минусы: APK/release увеличивается примерно на 35 МБ; при первом использовании нужна распаковка и запись в `filesDir` (ещё место на диске, точный размер измерить).
- Реализация: asset копируется/распаковывается нативно (`GZIPInputStream` -> временный файл -> SHA-256 -> atomic rename) в `context.filesDir/asr/<modelId>/<version>/`; сырой `.tzf` не хранится в assets; при ошибке checksum файл удаляется и показывается `MODEL_CORRUPT`.

**Вариант B - скачивание по требованию.**

- Плюсы: меньше APK, можно добавлять языковые пакеты и обновлять модели без релиза приложения.
- Минусы: нужен канал доставки, checksum, обработка метрического трафика/отмены/докачки, offline первый запуск не работает; нельзя скачивать напрямую с HuggingFace без решения владельца и проверки политики.
- Реализация: self-hosted endpoint OMP или доверенный CDN, HTTPS, SHA-256 из manifest, атомарная запись; query/UI загрузки и удаления модели; без согласия пользователя трафик не тратить.

Для обоих вариантов нужен `modelManifest` с `modelId`, `version`, `languages`, `assetName`/`url`, `compressedSha256`, `uncompressedSha256`, `compressedBytes`, `uncompressedBytes`, `license`. Модель загружается лениво, только при первом голосовом вводе; одновременно в памяти одна модель; при нехватке памяти/фоне модель выгружается и загружается снова при следующем использовании.

### 6.3. Лицензии и attribution

- В `docs/knowledge` и/или `THIRD_PARTY_NOTICES` добавить Apache-2.0 текст TinyASR, ссылку на pinned commit, attribution YODAS v3 (CC BY 3.0) и Silero VAD (MIT).
- Модели распространяются под Apache-2.0 по README/HuggingFace; перед релизом проверить наличие `LICENSE`/`NOTICE` и условий распространения моделей.
- Не менять лицензию проекта и не добавлять GPL-компоненты.

## 7. Нефункциональные требования и ограничения

- **Платформа MVP:** Android Phone, `minSdk 24`, `targetSdk 37`, `compileSdk 37`, NDK `28.2.13676358`; основная проверка - Samsung SM-G998B (S21), Android 15, `arm64-v8a`. Для других ABI модуль должен возвращать `NATIVE_UNAVAILABLE`, если библиотека не собрана; сборка под все ABI - отдельное решение.
- **iOS:** в репозитории есть `apps/mobile/ios`, но CI macOS-раннер отсутствует; нативный Swift-адаптер и `NSMicrophoneUsageDescription` - future phase, без обещаний в MVP. JS-интерфейс не зависит от Android API.
- **Производительность (цели spike, подтвердить на S21):** отсутствие ANR и блокировки JS-потока; загрузка уже распакованной модели - до 3 с; первый `partial` после начала речи - до 1 с; `stop` -> финальный текст для 10-секундной фразы - до 1.5 с. Если цель не достигается, UI обязан оставаться отзывчивым и показывать состояние загрузки/обработки.
- **Память:** по README модель занимает около 120 МБ RAM; на устройстве измерить `dumpsys meminfo` до/во время/после. Не держать сырой `.tzf` в куче одновременно с моделью: использовать `tinyasr_load_file`. Ограничить сессию 30 с и следить за известным риском #127.
- **Потоки:** один worker thread на сессию; `tinyasr_set_threads`/pinning только до создания сессии; после `finish`/`cancel` освобождать ресурсы; события в JS отправлять через React queue.
- **Безопасность:** модель и PCM в app-private storage/памяти; проверять SHA-256; не принимать произвольные пути из JS; нативный слой проверяет разрешение; не логировать текст/аудио; не ослаблять TLS/сетевые правила проекта.
- **Доступность:** кнопка с `accessibilityLabel`, поддержка TalkBack, контраст по токенам, локализация ru/en, отсутствие зависимости от клавиатуры.

## 8. Этапы внедрения

### Phase 0. Spike и gate (обязателен до кода UI)

1. Зафиксировать commit TinyASR, добавить provenance и собрать `libtinyasr.a` под `aarch64-linux-android` API 24.
2. Загрузить `en-ru-uk.tzf.gz` и `silero_vad.onnx.gz`, измерить распакованные размеры и SHA-256, проверить `tinyasr_version() == 10`.
3. Собрать минимальный нативный smoke: `AudioRecord` -> PCM -> `tinyasr_session_*` и `tinyasr_file_*`; проверить на S21.
4. Проверить известные риски upstream: #165 (короткие фразы, особенно 1-2 слова), #127 (длинная речь без слов / шум), #162 (качество live-текста), #85 (RU/EN термины и шум). Зафиксировать пустые ответы и выбранную стратегию: применить проверенный upstream-фикс/новый pin или ограничить сценарий.
5. Измерить время загрузки, первый `partial`, финальный текст, CPU/память/нагрев; проверить `VOICE_RECOGNITION` против `MIC`.
6. Решение gate: продолжать только если short-phrase качество приемлемо для поиска или есть проверенный фикс; иначе остановить и вернуться с фактами.

### Phase 0: проект плана spike и порогов gate (проект для утверждения)

**Статус раздела:** утверждён владельцем 2026-12-31 вместе с ADR-040. План,
пороги gate (включая пороги с пометкой «предложение OMP») и список на
утверждение из этого раздела утверждены 2026-12-31. Они есть в обоих
документах: в этом разделе ТЗ и в ADR-040
(`docs/knowledge/11-ADR/ADR-040 Mobile Native ASR Module.md`, раздел «Phase 0
Spike Plan and Proposed Gate (проект для утверждения)»).

#### Что собрать

1. **Vendored исходники TinyASR.** Только `Cargo.toml`, `src/**`,
   `include/**`, `LICENSE`, `README.md` на pinned commit
   `c2e03f26442ab2e4b9e14c3919a85eede2f86d84`; файл provenance с URL, commit,
   датой и автором. Модели и checkpoints не копировать.
2. **Native-сборку.** Скрипт сборки `libtinyasr.a` под
   `aarch64-linux-android`, API 24, NDK `28.2.13676358`; JNI shim
   `libomp_asr.so` с обёртками для `AudioRecord -> PCM -> tinyasr_session_*`
   и `tinyasr_file_*`; проверка `tinyasr_version() == 10`.
3. **Модели и manifest-черновик.** `en-ru-uk.tzf.gz` и `silero_vad.onnx.gz`
   из pinned upstream; измерить `compressedBytes`, `uncompressedBytes`,
   `compressedSha256`, `uncompressedSha256`; проверить распаковку gzip во
   временный файл в app-private storage, SHA-256 и atomic rename. Ошибка
   checksum даёт `MODEL_CORRUPT`, временный файл удаляется.
4. **Smoke-harness на S21.** Отдельная debug/release сборка без продуктивного
   UI: выбор языка `ru`/`en`, выбор источника `VOICE_RECOGNITION` или `MIC`,
   кнопки `start`, `stop`, `cancel`, `release`, вывод `partial`, финального
   текста, кода ошибки, времени и памяти. Лимиты 30 секунд и 0,3 секунды
   работают в native. Аудио хранится только в памяти; распознанный текст не
   пишется в logcat. Проверка идёт на release-сборке без Metro.
5. **Набор тестовых фраз.** 20 чистых фраз на `ru` и 20 на `en` (короткие
   1-2 слова, средние 3-6 слов, одна длинная около 10 секунд), 5 смешанных
   RU/EN фраз, 30 секунд шума без слов, 30 секунд тишины, 30 секунд
   непрерывной речи. Для каждой фразы есть эталон и список ключевых слов.

#### Что измерить на S21

- Версию API, SHA-256 и размеры моделей до и после распаковки.
- Время первой распаковки, холодной и тёплой загрузки модели; первый
  `partial`; время `stop -> финал` для 10-секундной фразы; отсутствие ANR и
  блокировки JS-потока.
- Качество `partial` и финала: пустые результаты, совпадение ключевых слов,
  WER/CER после нормализации. Отдельно issues #165, #162, #85.
- Риск #127: 30 секунд шума без слов, 3 повтора; время сессии и память.
- Память через `dumpsys meminfo` до, во время загрузки, во время сессии и после
  `release`; пик PSS; 10 циклов `start/stop/release`.
- CPU, загрузка ядер, температура и батарея до и после 10 сессий; размер
  `filesDir/asr/...` после распаковки.
- Сравнение `MIC` и `VOICE_RECOGNITION` на одинаковых фразах.
- Ошибки: нет модели, повреждённая модель, отказ в разрешении, повторный
  `start`, `cancel`. Приватность: нет аудиофайлов в `filesDir`/`cacheDir`, нет
  текста в logcat, нет сетевых запросов во время распознавания.

#### Предлагаемые пороги gate

| Порог | Проект значения | Откуда и статус |
|---|---|---|
| Версия API | `tinyasr_version() == 10` | Проверяемый факт; требование ТЗ |
| Модели | SHA-256 и размеры совпадают с manifest; повреждённая или отсутствующая модель даёт ошибку без падения | Требование ТЗ; числовой порог не нужен |
| Тёплая загрузка модели | не дольше 3 с | ТЗ, раздел 7; цель из ТЗ, утверждена 2026-12-31 как порог gate |
| Первый `partial` | не позже 1 с после начала речи | ТЗ, раздел 7; то же |
| `stop -> финал` для 10-секундной фразы | не дольше 1,5 с | ТЗ, раздел 7; то же |
| Отзывчивость | нет ANR и блокировки JS-потока | Требование ТЗ; нужно подтвердить |
| Пустой финальный текст на чистых коротких и средних фразах | не более 1 из 20 на язык (`ru` и `en` отдельно) | Предложение OMP; утверждено 2026-12-31 |
| Совпадение ключевых слов | не менее 90% фраз, где все ключевые слова распознаны верно после нормализации, на язык | Предложение OMP; утверждено 2026-12-31 |
| Длинная 10-секундная фраза | нормализованная доля ошибок финала не выше, чем у `partial` | Предложение OMP по риску #162; утверждено 2026-12-31 |
| Пик PSS | не более 250 МБ сверх baseline | Предложение OMP. Ориентир README около 120 MiB RAM; измерений OMP нет; утверждено 2026-12-31 |
| Остаток после `release` | не более 40 МБ PSS сверх baseline | Предложение OMP; утверждено 2026-12-31 |
| 10 циклов `start/stop/release` | без монотонного роста памяти; остаток после `release` в пределах порога выше | Предложение OMP; утверждено 2026-12-31 |
| 30 секунд шума без слов | сессия останавливается по лимиту 30 с; память без бесконечного роста | Лимит из ТЗ, риск #127; количественный предел роста памяти не задан, порог утверждён 2026-12-31 |
| Смешанные RU/EN фразы и шум | деградация фиксируется, решение о допустимости принимает владелец | Риск #85; числовой порог не задан, решение по допустимости принимает владелец (утверждено 2026-12-31) |
| Выбор источника аудио | `MIC` или `VOICE_RECOGNITION` по лучшему качеству и стабильности | ТЗ требует проверку; утверждено 2026-12-31 |
| Стабильность | 0 падений и 0 ANR за весь прогон | Требование ТЗ; нулевой допуск утверждён 2026-12-31 |
| Приватность | нет аудиофайлов, нет текста в logcat, нет сети во время распознавания | Требование ТЗ |

#### Что утвердить владельцу до старта spike

1. Набор фраз и размер выборки: 20 `ru` + 20 `en`, 5 смешанных, шум,
   тишина, 30 секунд речи.
2. Определение «чистой фразы», правила нормализации и совпадения ключевых
   слов, пороги: не более 1 пустого из 20 на язык, не менее 90% совпадения.
3. Правило сравнения финала с live-текстом для длинной фразы.
4. Числа памяти: пик 250 МБ PSS сверх baseline, остаток 40 МБ после `release`,
   10 циклов без монотонного роста. Допускается подтвердить эти числа или
   разрешить откалибровать их после первых замеров S21, но до решения gate.
5. Количественный предел роста памяти на 30-секундном шуме и правило
   допустимости деградации на смешанных RU/EN фразах и шуме.
6. Критерий выбора между `MIC` и `VOICE_RECOGNITION`.
7. Считать ли цели 3 с / 1 с / 1,5 с жёстким gate или допустимым fallback
   при условии, что UI остаётся отзывчивым.
8. Утвердить ADR-040 или разрешить Phase 0 как исследовательский spike без
   обязательств по Phase 1. До решения ADR остаётся `proposed`.

### Phase 1. Нативный слой и модели

- Vendored TinyASR, скрипт сборки, JNI shim, `OmpAsrModule.kt`/`OmpAsrPackage.kt`, регистрация в `MainApplication.kt`.
- `NativeOmpAsr.ts`, `platform/asr.ts`, `services/voiceSearch.ts`, `modelManifest`, распаковка/проверка/удаление модели.
- Разрешение `RECORD_AUDIO`, `AndroidManifest.xml`, обработка отказа и permanently denied.
- Unit-тесты JS/state machine, Kotlin/JVM тесты на PCM-конвертацию и manifest, проверка отсутствия текста в логах.

### Phase 2. UI и device smoke

- `VoiceInputButton` в `CatalogScreen.tsx` и `TorrServerScreen.tsx`, i18n ru/en, состояния загрузки/записи/ошибки/отмены.
- Автоостановка по `eou`/тишине, лимит 30 с, отмена при background/back/unmount.
- Проверка на S21: permission allow/deny/permanent deny, offline/airplane, первый и повторный запуск, пустой результат, шум, отмена, два быстрых нажатия, сворачивание, release APK.
- Замеры памяти/времени и фиксация в отчёте; проверка, что аудио не сохраняется и в logcat нет текста.

### Phase 3. Hardening и расширение

- CI: сборка нативной библиотеки и APK с моделью или manifest; проверка checksum/лицензий; тесты на corrupt model.
- Мониторинг upstream и обновление pin только с regression-тестами.
- По решению владельца: `tinylid` (автоопределение языка), `tinypar`, дополнительные языковые пакеты, download-on-demand, iOS-адаптер, субтитры/плеер (ADR-038, отдельное ТЗ).

## 9. Проверки и критерии приёмки

**Автоматические:**

- `vitest` для `services/voiceSearch.ts` и `platform/asr.ts` с fake native: состояния, permission denied, cancel, timeout, пустой текст, коды ошибок, нормализация текста, отсутствие логирования текста.
- TypeScript, eslint, Android Gradle build и release-сборка (сейчас R8/minify выключен; при включении - проверить keep-правила JNI); тест checksum/manifest; проверка, что `.so` и модели не попадают в git.
- Проверка сборки `libtinyasr.a`/`libomp_asr.so` под `arm64-v8a` в CI или воспроизводимом локальном скрипте; версия API и SHA-256 моделей должны совпадать с manifest.

**На реальном устройстве (S21):**

- Кнопка микрофона работает в обоих полях; итог вставляется в поле, автопоиск не запускается.
- Permission prompt только по нажатию; отказ и постоянный отказ не ломают экран; есть путь в настройки.
- Русские и английские короткие и длинные поисковые фразы; шум; тишина; отмена; сворачивание/блокировка; лимит 30 с.
- Первый запуск (распаковка/загрузка модели) и последующие запуски; повреждённая модель; нехватка места; offline.
- Нет аудиофайлов в `filesDir`/`cacheDir`; нет распознанного текста в logcat; память возвращается после завершения; UI не блокируется.
- Release APK с моделью (или manifest-загрузкой по выбранному варианту) проверен на S21.

**Критерий готовности MVP:** все сценарии выше проходят на S21, а Phase 0 gate закрыт с зафиксированными метриками; открытые upstream-риски либо исправлены в выбранном pin, либо явно ограничены и приняты владельцем.

## 10. Риски и митигации

| Риск | Митигация |
|---|---|
| Молодой upstream, нет релизов и тегов, API/формат моделей могут измениться | Pin commit `c2e03f2`, проверка `tinyasr_version() == 10`, manifest версии модели, обновление только через отдельный PR с regression-тестами |
| Issue #165: короткие фразы могут вернуться пустыми | Phase 0 gate на коротких фразах; проверить upstream-фикс/новый pin; в UI показать «Не удалось распознать» и оставить поле; не скрывать дефект |
| Issue #127: рост памяти/времени live-сессии на шуме | Жёсткий лимит 30 с, явный `cancel`/`stop`, не оставлять сессию после endpoint; при необходимости использовать файловый режим с ограниченным окном; проверка на шуме |
| Issue #162: низкая точность live-текста | Второй полный проход `tinyasr_file_*` для финала; partial считать предварительным; проверить на S21 |
| Issue #85: RU/EN code-switching и шум | Не обещать идеальную точность; тестировать реальные запросы; при необходимости ограничить подсказки/язык; следить за upstream |
| C ABI/паника в Rust | Header обещает проверку модели при загрузке и NULL-safe вызовы; проверить это тестом повреждённой модели и неверного пути. PR #164 предлагает дополнительную защиту C ABI через `catch_unwind`; проверить его после merge и не допускать падения нативного кода в UI |
| Размер APK/памяти и модель | Вариант A/B по решению владельца; lazy load, одна модель, выгрузка, замеры на S21; не включать все языки |
| Лицензии/attribution | Добавить Apache-2.0/NOTICE, атрибуцию YODAS v3 и Silero VAD; проверить перед релизом |
| Permission/privacy | Runtime-запрос, отмена в фоне, отсутствие сохранения аудио, tag-only логи, нет сетевого ASR |
| iOS/другие ABI/устройства | MVP Android arm64; интерфейс платформенно-нейтральный; iOS и прочие ABI только после отдельного плана и сборки |

## 11. Открытые вопросы к владельцу

1. Подтвердить scope MVP: только голосовой ввод в два поля поиска или нужны ещё субтитры/диктовка в первом релизе.
2. Выбрать поставку модели: A (в APK, ~35 МБ gzip + место после распаковки) или B (загрузка по требованию с checksum и self-hosted каналом).
3. Подтвердить языки MVP: только `ru`/`en` по локали UI или сразу `tinylid` и автоопределение (включая `uk`).
4. Подтвердить, что iOS-адаптер и iOS-permission откладываются до отдельной фазы.
5. Нужен ли отдельный ADR по native ASR-модулю, модели и permission до реализации (по правилам репозитория архитектурное решение и новая платформенная зависимость требуют ADR/подтверждения).
6. Утвердить проект плана Phase 0 и числовые пороги gate из раздела «Phase 0: проект плана spike и порогов gate (проект для утверждения)» либо вернуть их на доработку. До утверждения пороги считаются предложением OMP. **Закрыто 2026-12-31:** владелец утвердил ADR-040, план Phase 0 и пороги gate.

## 12. Источники (проверено 2026-12-31)

- https://github.com/dkaraush/tinyasr (commit `c2e03f26442ab2e4b9e14c3919a85eede2f86d84`)
- https://github.com/dkaraush/tinyasr/blob/main/README.md
- https://github.com/dkaraush/tinyasr/blob/main/include/tinyasr.h
- https://github.com/dkaraush/tinyasr/blob/main/include/tinylid.h
- https://github.com/dkaraush/tinyasr/blob/main/Cargo.toml
- https://github.com/dkaraush/tinyasr/blob/main/LICENSE
- https://github.com/dkaraush/tinyasr/issues/165, /issues/127, /issues/162, /issues/85, `/pull/164`
- https://huggingface.co/TelegramMessenger/TinyASR
- `docs/knowledge/11-ADR/ADR-022 Mobile Stack React Native.md`
- `docs/knowledge/11-ADR/ADR-025 Rust Core Stack.md`, `ADR-026 Mobile FFI Contour.md`
- `docs/knowledge/11-ADR/ADR-038 Player Engine and Player API.md` (draft)
- `docs/knowledge/08-Security/Security Principles.md`
- `docs/superpowers/specs/2026-12-28-mobile-parsers-search-design.md`
- текущий код: `apps/mobile/package.json`, `apps/mobile/android/app/build.gradle`, `apps/mobile/android/build.gradle`, `apps/mobile/src/ui/CatalogScreen.tsx`, `apps/mobile/src/ui/TorrServerScreen.tsx`, `apps/mobile/src/platform/torrent-engine/NativeOmpNsd.ts`, `core/rust/build-android-ffi.ps1`
