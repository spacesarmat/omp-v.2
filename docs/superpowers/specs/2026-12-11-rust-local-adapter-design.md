# Дизайн: rust-local адаптер за `TorrentEngine` + Engine Manager (TS-слой)

**Дата:** 2026-12-11
**Статус:** approved (одобрено владельцем 2026-12-12)
**Основание:** мастер-план `docs/superpowers/plans/2026-12-11-rust-engine-plan.md` («Фаза 5»,
Global Constraints); ADR-025 «Rust Core Stack» (approved), ADR-026 «Mobile FFI Contour»
(approved); spike-отчёт Фазы 3 `docs/superpowers/reports/2026-12-11-rust-engine-phase3-spike.md`
(GO); решение владельца 2026-12-11: **вариант (b) — Engine Manager в TypeScript-слое**,
Rust получает чистый librqbit-адаптер (без manager-логики в Rust); разрешение на Фазу 5
дано владельцем («Фаза 5 вариант Б», Global Constraints: «каждая фаза — только после
явного разрешения владельца»).

---

## 1. Цель и границы

**Цель:** второй адаптер контракта `TorrentEngine` — локальный движок на librqbit 9.1.0
(Apache-2.0, резервная ветка D-B) — плюс Engine Manager в TS-слое (регистрация движков,
capabilities, выбор, fallback-политика TOR-005) и мост событий в `contracts/events`.

**Критерии выхода Фазы 5 (мастер-план):** TOR-016 и TOR-005 покрыты тестами;
contract-тесты зелёные; security-ревю.

**Вне объёма Фазы 5:**
- iOS-верификация (Фаза 6; открытый вопрос о раннере — ADR-025);
- плеер/стриминг (HTTP API `/stream` с Range) — отдельный трек (RN-аудит, MediaPlatform);
  для Фазы 5 HTTP API движка НЕ используется (in-process `Api`-фасад);
- network-адаптер TorrServer (компаньон-трек D-A, отдельный план);
- async FFI (R-2: sync-first, потребитель не появился);
- TV/desktop.

## 2. Верифицированные факты (2026-12-11, discovery + личная верификация сениора)

1. **FFI-поверхность** (`core/rust/crates/omp-ffi/src/api.rs`): объект `RustEngine`
   (UniFFI proc-macros 0.33.0), sync-first: `new()` (constructor, hard-wired
   `StubEngine`), `initialize(EngineConfig)`, `start()`, `stop()`,
   `add_torrent(AddTorrentRequest) -> String`, `listTorrents()`,
   `getTorrentStatus(infoHash)`, `getEngineStatus()`. Ошибки — rich-enum `FfiError`
   (6 вариантов, 1:1 с контрактным `EngineErrorCode`).
2. **Тред-шов** (`engine.rs:38-65`): `pub trait EngineBackend: Send + Sync` с 7 методами;
   документация явно фиксирует: «the librqbit adapter lands in plan Phase 5 behind the
   same interface; the FFI surface must not change when the backend is swapped».
   `StubEngine` — не заглушки, а полная in-memory реализация с правилами жизненного
   цикла (12 тестов `tests/stub_engine.rs`).
3. **Модели** (`core/rust/crates/omp-engine/src/models.rs`): serde-зеркало схемы
   контракта, включая manager-модели TOR-005 (`EngineManagerConfig`, `EngineCapabilities`,
   `EngineHealth`, `EngineFallbackPolicy`, `EngineId`, `EngineKind`) и `EngineEvent`
   (4 варианта, internally tagged). Fixture-тесты кросс-языковые
   (`tests/contract_fixtures.rs` читает `contracts/torrent-engine/fixtures/`).
4. **Spike Фазы 3 — GO** (отчёт, §1/§7): всё проверено на S21 (magnet+DHT-only download,
   stream/seek SHA256×3, fastresume, pause/resume, rate-limit, 30-мин фон с выключенным
   экраном, kill -9 → resume). RAM пик ~38 MB; **CPU ~90–98% ядра** (п. оптимизации
   Фазы 5: лимиты соединений). Критично: **ENC-3B** — reqwest 0.13 `rustls` на Android
   тянет rustls-platform-verifier, который паникует без JVM-инициализации: любой
   HTTPS-трекер-анонс в чистом native-бинарнике роняет воркер → FFI-слой обязан
   инициализировать platform-verifier из Kotlin до первого HTTPS-вызова.
   **ENC-3A**: feature `http-api` требует `tracing-subscriber-utils` (баг upstream 9.1.0).
   Отклонение: у librqbit 9.1.0 нет флага sequential-download — stream-aware
   prioritization (целостность подтверждена SHA256).
5. **Kotlin-контур**: generated bindings `bindings/kotlin/uniffi/omp_ffi/omp_ffi.kt`
   (JNA; u64 → `kotlin.ULong`; enum UPPER_SNAKE_CASE; `FfiException` с `IoException`/
   `NetworkException`); hand-written обёртка `bindings/turbomodule/OmpTorrentEngineModule.kt`
   — **staging, не скомпилирована** ( JNI-вызовы не верифицированы); prerequisite
   (скелет `apps/mobile`) теперь в main (PR #26, `52d4005`). JNI-правило:
   `AttachCurrentThread` на каждом Rust→JVM callback-пути (dormant, пока sync-first).
6. **Контракты TS**: `@omp/torrent-engine-contracts` — 8 ajv-валидаторов, 16 fixtures,
   manager-модели в схеме; `@omp/event-contracts` — envelope (type/source reverse-DNS,
   `schemaVersion ≥ 1`, timestamp с offset, payload — свободный object); **`core/event-bus`
   существует** (`EventBus.subscribe(type)/publish(envelope)`, publish валидирует
   envelope через ajv); engine-событий через envelope ещё не проектировали — конвенция
   новая (раздел 3.3).
7. **ADR-024 — proposed** (в Decision Log записи нет): его решение 8 («rust-движок —
   отдельный план после зелёного PR companion-плана») устарело относительно решения
   владельца-вопроса №5 мастер-плана («rust-local приоритетен как технический трек»,
   2026-12-11) и текущего приказа владельца; ADR-024 не трогаем.
8. **architecture-checks**: `core` в allowlist — новый `core/engine-manager` проходит
   проверку 3 автоматически; проверка 4 (ADR integrity) затрагивается только при
   записи в Decision Log (после утверждения ADR-027, если владелец его approves).

## 3. Архитектура

### 3.1 Rust: librqbit-адаптер

**Размещение — два варианта (решение D1, требуется одобрение):**

- **Вариант A (рекомендуется, дословно по ADR-025 решение 1):** модуль `librqbit`
  внутри `crates/omp-engine` под cargo-feature `librqbit` (по умолчанию выключена);
  модуль оперирует контрактными моделями (`omp_engine::models`), владеет tokio-runtime
  и blocking-мостами (`Handle::block_on`; spike-паттерн `main.rs:48-58`); в `omp-ffi`
  — тонкая обёртка `LibrqbitBackend`, реализующая `EngineBackend` через уже существующие
  конверсии (`to_contract()` / `From<contract>`), под той же feature.
- **Вариант B:** весь адаптер внутри `crates/omp-ffi` под feature `librqbit` — меньше
  кода (нет двойного прослойочного слоя), но отступает от формулировки ADR-025
  («omp-engine — типы контракта + адаптер librqbit»); потребовал бы пометки в ADR-025
  или решения владельца об отклонении.

Оба варианта: feature по умолчанию **off** → CI-джоб `rust` не тянет librqbit
(митигция R-4); Android-сборка `.so` включается флагом.

**Выбор backend'а:** `RustEngine::new()` под `cfg(feature = "librqbit")` создаёт
librqbit-адаптер, иначе `StubEngine`. Сигнатура constructor'а не меняется — FFI-поверхность
идентична (правило ADR-026). Bindings перегенерируются только при изменении поверхности
(не меняем — checksums-защита от stale-lib сохраняется).

**Отображение на `EngineBackend` (паритет правил с `StubEngine`, пиннится тестами):**
- `initialize`: пустые dirs → `InvalidInput`; создание `Session::new_with_opts` с
  **явными путями** (Android-finding spike: `DhtSessionConfig::default()` резолвит home
  в read-only `/` → обязателен `config_filename` в app-data) + `SessionPersistenceConfig::Json`
  (fastresume); состояние → `Initializing`;
- `start` → `Ready` (Session::start); `stop` → `Stopped` (session.stop, config сохраняется);
  операции вне `Ready` → `EngineStopped` (как у StubEngine);
- `add_torrent`: in-process `Api`-фасад (НЕ HTTP); magnet → `AddTorrent::from_url`,
  `.torrent`-байты → `torrent_from_bytes`; info-hash — из librqbit после получения
  метаданных (до метаданных — статус `metadata`, хэш может быть неизвестен: см. п. про
  `infoHash` ниже);
- `list_torrents` / `get_torrent_status`: `Api`-состояния → `TorrentStatus`
  (progress/rates/files; rate-limit из spike-отчёта);
- состояния: queued/metadata/downloading/seeding/paused/checking/error — карта из
  внутренних состояний librqbit (таблица фиксируется в задаче реализации, отклонения —
  в отчёт);
- `AddTorrentOptions.sequential`: у librqbit 9.1.0 флага нет — семантика
  stream-aware prioritization (documented deviation spike-отчёта); поле контракта
  сохраняется, маппинг документируется;
- `EngineConfig` расширять не обязательно; лимиты соединений/писов (митигция CPU
  90–98%) — через `SessionOptions` с константами-дефолтами (значение фиксируется
  device-замером Фазы 5).

**`infoHash` в `add_torrent` (открывающий вопрос реализации):** spike-контракт
`AddTorrentRequest.infoHash` опционален; librqbit возвращает хэш только после метаданных.
Решение: `add_torrent` возвращает хэш из запроса, если задан; иначе — engine-генерированный
placeholder-протокол StubEngine здесь НЕ применим (хэш обязан быть настоящим).
Варианты: (а) дождаться метаданных синхронно с таймаутом → `InvalidInput`/`Unknown`
при таймауте; (б) расширить FFI-поверхность (статус `metadata` без хэша + poll
`getTorrentStatus` по внутреннему id). Рекомендация: (а) с таймаутом для v1
(sync-first, без изменения поверхности); (б) — если device-проверка покажет
неприемлемое поведение. Финал фиксируется в плане реализации по результатам smoke.

**ENC-3B (обязательное требование интеграции):** инициализация
rustls-platform-verifier из Kotlin ДО первого HTTPS-вызова (bootstrap TurboModule);
без неё HTTPS-трекеры паникуют воркер. В device-smoke Фазы 5 — либо verifier-init,
либо явный DHT-only прогон (фиксировать в отчёте).

### 3.2 TS: Engine Manager (вариант (b) владельца)

**Размещение — два варианта (решение D3):**

- **Вариант A (рекомендуется):** новый пакет `core/engine-manager` (`@omp/engine-manager`,
  чистый TS без RN/Node/DOM — ADR-011 D5; vitest-тесты в существующем CI-джобe `test`;
  переиспользуем TV/desktop-треками; зависит от `@omp/torrent-engine-contracts` +
  `@omp/event-bus` + `@omp/event-contracts` + `@omp/diagnostics` — все
  workspace, без внешних зависимостей).
  Обоснование нового пакета: manager-модели уже заложены в контракте Фазы 1 именно под
  реализацию («Реализация выбора/fallback — этапы 3–4», contracts/torrent-engine README);
  гибрид-аудит называет слой «новым, в репозитории не проектированным».
- **Вариант B:** `apps/mobile/src/platform/engine-manager` — меньше пакетов, но логика
  выбора/fallback становится нетестируемой вне RN-контекста и неповторно используемой.

**Интерфейсы (чистый TS, модели контракта):**

```ts
interface TorrentEngineAdapter {
  readonly engineId: EngineId;            // 'rust-local' | 'network-torrserver' | ...
  capabilities(): Promise<EngineCapabilities>;
  health(): Promise<EngineHealth>;
  initialize(config: EngineConfig): Promise<void>;   // TS-типы, не FFI
  start(): Promise<void>;
  stop(): Promise<void>;
  addTorrent(request: AddTorrentRequest): Promise<string>;  // infoHash
  listTorrents(): Promise<TorrentStatus[]>;
  getTorrentStatus(infoHash: string): Promise<TorrentStatus>;
  getEngineStatus(): Promise<EngineStatus>;
  dispose(): Promise<void>;
}
```

Async-интерфейс на уровне TS допустим (sync-first ограничение — про FFI/Rust-границу;
TS-слой сам асинхронен по природе RN). FFI-адаптер в `apps/mobile/src/platform/
torrent-engine/` (ADR-022 D6) реализует интерфейс поверх TurboModule (методы
TurboModule'а sync → обёртка резолвит сразу).

**EngineManager (ядро, вариант A):**
- `register(adapter)` / `unregister(engineId)`;
- конфигурация — `EngineManagerConfig` из контракта (preferredEngine/fallbackEngine/
  fallbackPolicy);
- выбор движка (TOR-005): `prefer-network` — primary = preferred, при `health.status`
  `unavailable`/`degraded` → fallbackEngine; `prefer-local` — симметрично;
  `network-only`/`local-only` — второй движок не используется, при недоступности
  primary → `EngineError` (`engine_stopped`/`unknown` + retryable);
- ошибки всех адаптеров нормализуются в контрактный `EngineError` (code/retryable/message);
- события: при polling-цикле (3.3) менеджер диффит состояния и публикует envelopes
  в `EventBus`;
- state-машина движка: `EngineStatus.state` — источник истины для health-деривации
  (`ready` → healthy; `initializing` → degraded; `stopped`/`error` → unavailable + message).

**Network-адаптер в Фазе 5 НЕ реализуются** (TorrServerClient — отдельный трек);
в тестах TOR-005 используется `FakeEngine` (оба движка). Production-v1: зарегистрирован
только rust-local; менеджер корректно деградирует («preferred unavailable, fallback
отсутствует» → EngineError).

### 3.3 Мост событий → `contracts/events` (решение D2 + конвенция D4)

Конвенция envelope (новая — фиксируется одобрением; alternatives в D4):
- `type`: `torrent.engine.torrent-added` | `torrent.engine.torrent-completed` |
  `torrent.engine.torrent-progress` | `torrent.engine.engine-stopped`
  (1:1 с `EngineEvent.type`, паттерн `^[a-z0-9-]+(\.[a-z0-9-]+)+$` соблюдён);
- `source`: `org.omp.<engineId>` (напр. `org.omp.rust-local`);
- `schemaVersion`: 1; `timestamp`: UTC с offset (`toISOString()`); `id`: uuid;
  `payload`: JSON `EngineEvent` (валидируется `validateEngineEvent` перед publish —
  payload в envelope — свободный object, валидация на стороне издателя);
- `correlationId`: опционально (сессия UI).

**Доставка — два варианта:**
- **Вариант A (рекомендуется, v1):** TS-деривация — менеджер поллит
  `listTorrents`/`getTorrentStatus` (интервал ~1-2 с, настраиваемый) и диффит
  состояния → синтезирует `EngineEvent` (added: новый infoHash; completed: progress
  0.999→1/state seeding; progress: дельта progress/rate; engine-stopped: state change).
  Плюсы: нулевое изменение FFI-поверхности, sync-first сохранён (R-2: реального
  async-потребителя пока нет), вся логика в чистом TS (тестируется vitest).
  Минус: грубее переходов (быстрый download между поллами = пропущенный
  torrent-completed — компенсируется final-state diff'ом: completed выводится из
  состояния, а не из перехода).
- **Вариант B:** новый FFI-метод `drain_events() -> Vec<EngineEvent>` (Rust пишет
  события internally). Точные переходы, но: расширение FFI-поверхности (перегенерация
  bindings), Rust-сторона событий — больше работы; оправдано при появлении реального
  потребителя точных переходов (R-2). Откладывается.

`EventBus.publish` уже валидирует envelope (ajv) — издатель не дублирует валидацию;
`validateEngineEvent` применяется к payload до упаковки.

### 3.4 Интеграция в `apps/mobile` (гейт Фазы 4: device smoke на S21)

Prerequisite снят (скелет в main, PR #26). Шаги (по README `bindings/turbomodule/`):
1. TurboModule Codegen spec (TS) в `apps/mobile/src/platform/torrent-engine/`
   (New Architecture, RN 0.89); u64-поля (`downloadRateBps`, `uploadRateBps`,
   `totalSizeBytes`, `progressBytes`, `sizeBytes`) → **string** в spec (митигция
   потери точности JS > 2^53, документированная ловушка); enum'ы → wire-строки
   (маппинг UPPER_SNAKE_CASE → kebab-case на стороне Kotlin-обёртки);
2. миграция staging-обёртки `OmpTorrentEngineModule` в `NativeModule`-базу
   (`reactContext`), generated bindings (`omp_ffi.kt`) в source set;
3. зависимости (обоснование в PR, ADR-026 решение 4): `net.java.dev.jna:jna:<v>@aar`
   (≥ 5.12.0; JAR не содержит ARM64 `libjnidispatch.so`); kotlinx-coroutines — НЕ
   добавляем (sync-first; только при появлении async);
4. `libomp_ffi.so` (arm64-v8a) в `jniLibs/` — сборка `pwsh -File
   core/rust/build-android-ffi.ps1` (Windows host; 0.67 MB на StubEngine-конфигурации;
   с librqbit-features размер изменится — фиксируется в отчёте);
5. ENC-3B: platform-verifier init в Kotlin-bootstrap;
6. composition root (`apps/mobile/src/app/`): wiring EngineManager + EventBus +
   FFI-адаптер;
7. **device smoke S21 (гейт принятия FFI-контура, ADR-026 решение 3):** двухэтапно —
   (этап 1) контур на `StubEngine`: crash-free init/start/add/list/status через RN;
   (этап 2) реальный адаптер: add magnet → DHT download → статусы → fastresume после
   рестарта. Провал любого этапа — остановка, отчёт владельцу.

Порядок относительно Rust-адаптера: smoke-этап 1 (StubEngine) можно выполнить до
готовности librqbit-адаптера (закрывает долг Фазы 4 независимо); этап 2 — после.

## 4. Security (пункт 4 Фазы 5 мастер-плана)

- **HTTP API движка не используется** (in-process `Api`-фасад) → нет loopback-поверхности,
  нет API-токенов, нет CWE-306/319 в Фазе 5. Если HTTP API появится позже (стриминг):
  loopback-only bind — обязательное требование сборки + аутентификация вызывающей
  стороны (аналог ADR-024 Security) + отдельный security-ревю.
- Секреты в Фазе 5 не нужны (нет кредов); когда появятся TorrServer-креды — только
  secure storage платформы (ADR-016 D4, ADR-023 D4), никогда в логах.
- Данные сессии (fastresume, DHT routing table) — app-private каталоги
  (`EngineConfig.data_dir`/`downloads_dir`); лимит кэша/задач — через `SessionOptions`
  (значения — по device-замерам).
- Приватность (ADR-017): diagnostics-слои не логируют infohash/содержимое торрентов;
  error-recorder EventBs — без payload-данных.
- Зависимости: librqbit `=9.1.0` (Apache-2.0, пин по ADR-025; обновление — отдельное
  решение), features: `rust-tls` (+ `sha1-ring` при необходимости; **без `http-api`**
  в Фазе 5 — ENC-3A не затрагивается); tokio (MIT, транзитивно через librqbit;
  runtime владеет адаптер). JNA AAR — floors ADR-026.

## 5. Тестирование и критерии выхода

| Критерий | Как покрывается |
|---|---|
| TOR-016 (cross-platform контракт) | существующие общие fixtures (ajv + serde, уже зелёные); conformance-тесты адаптера: правила `EngineBackend`-паритета (паттерн `stub_engine.rs`) против librqbit-бэкенда на хост-раннере (feature-gated, сеть — best-effort) + device smoke этап 2 |
| TOR-005 (fallback) | unit-тесты менеджера (vitest): матрица политик × health-состояний (healthy/degraded/unavailable), отсутствие fallback-движка, нормализация ошибок в `EngineError` |
| contract-тесты зелёные | CI: `test`-джоб (новое `core/engine-manager` подхватывается `pnpm -r`), `rust`-джоб (feature off — без изменений; опциональный шаг `--features librqbit` — решение в плане) |
| security-ревю | чек-лист раздела 4 + CodeRabbit по политике репозитория |
| device smoke S21 | crash-free + функциональный прогон (этапы 1-2), реальные результаты в отчёт (без выдуманных метрик) |
| architecture-checks | `core/engine-manager` — allowlist OK; UTF-8/no-BOM; ADR-027 (если approved) → Decision Log |

TDD: каждая задача плана — сначала тест (правила адаптера / менеджер / envelope),
затем реализация; регрессии CodeRabbit — именованные тесты (паттерн `review_regressions.rs`).

## 6. Документация (обязательное сопровождение)

- `docs/knowledge/03-Core/Rust Core.md` — статус Фазы 5;
- Module-док для `core/engine-manager` (Module Template) + обновление `docs/knowledge/00-Dashboard`;
- R1-док `12-Development/UniFFI TurboModule Contour.md` — статус device-smoke;
- мастер-план: чекбоксы Фазы 5 + пометка о варианте (b) (пункт про Engine Manager
  устарел в части размещения — см. D6);
- spike-отчёт не меняется (исторический факт);
- ADR-027 «Engine Manager placement» (proposed → approved владельцем → Decision Log):
  фиксирует решение (b) + выбранный вариант размещения + конвенцию событий.

Выполнено 2026-12-13 (owner-батчи 1–2): ADR-027 `approved` + Decision Log;
мастер-план — чекбоксы Фазы 5 + пометка о варианте (b); Module-док + Dashboard;
R1-док — статус device-smoke; `Rust Core.md` — статус Фазы 5.

## 7. Решения, требующие одобрения владельца

- **D1. Размещение librqbit-адаптера:** A — модуль в `omp-engine` (дословно ADR-025,
  feature-gated) + тонкая обёртка в `omp-ffi` *(рекомендуется)*; B — всё в `omp-ffi`
  (отступление от формулировки ADR-025).
- **D2. Доставка событий:** A — TS-деривация через polling, нулевое изменение FFI
  *(рекомендуется, R-2)*; B — `drain_events()` в FFI сейчас.
- **D3. Размещение Engine Manager:** A — `core/engine-manager` (чистый TS, тестируем,
  переиспользуем) *(рекомендуется)*; B — `apps/mobile/src/platform/`.
- **D4. Конвенция envelope:** `type = torrent.engine.<EngineEvent.type>`,
  `source = org.omp.<engineId>`, payload = валидированный `EngineEvent` *(рекомендуется)*.
- **D5. HTTP API не в Фазе 5** (in-process фасад; стриминг — отдельный трек) —
  подтвердить.
- **D6. Фиксация решения (b):** ADR-027 (proposed) + обновление мастер-плана + Decision
  Log после утверждения — подтвердить подход.
- **D7. Двухэтапный device smoke** (сначала StubEngine-контур = закрытие долга Фазы 4,
  затем реальный адаптер) — подтвердить.

## 8. Риски

| Риск | Митигция |
|---|---|
| CPU 90–98% ядра (spike) | лимиты соединений в `SessionOptions`; device-замер после настройки; батарея/температура — в отчёт |
| ENC-3B (HTTPS-трекеры) | platform-verifier init из Kotlin до первого HTTPS; smoke-план с явным DHT-only или verifier-init |
| JNI-crash при callback'ах (R-2) | v1 sync-first, callbacks нет; правило AttachCurrentThread зафиксировано в R1-доке — activo при переходе на variant B событий |
| CI build time (librqbit) | feature off по умолчанию; `rust`-джоб не меняется |
| u64 → JS precision | string-маппинг в TurboModule spec (ловушка документирована в обёртке/R1-доке) |
| нет sequential-флага librqbit | documented deviation (stream-aware prioritization); поле контракта `sequential` сохраняется |
| librqbit-тесты на хосте (сеть) | rule-тесты best-effort на хосте; реальный гейт — device smoke S21 |
| infoHash до метаданных | recommendation (а): таймаут синхронного ожидания; (б) — расширение поверхности, если smoke покажет проблему |

## 9. Связанные документы

- `docs/superpowers/plans/2026-12-11-rust-engine-plan.md` — мастер-план (Фаза 5);
- `docs/superpowers/reports/2026-12-11-rust-engine-phase3-spike.md` — spike GO;
- ADR-025 (Rust Core Stack, approved), ADR-026 (Mobile FFI Contour, approved),
  ADR-022 (D6 platform-адаптеры), ADR-023 (storage), ADR-011 D2/D5, ADR-017,
  ADR-019 D11, ADR-024 (proposed, не затронут);
- `contracts/torrent-engine/`, `contracts/events/`, `core/event-bus/`;
- `docs/architecture/hybrid-torrent-engine-audit.md` (§5.2, §6.3),
  `docs/architecture/react-native-migration-audit.md` (composition root).