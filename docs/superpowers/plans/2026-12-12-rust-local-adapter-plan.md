---
type: plan
status: proposed
date: 2026-12-12
tags: [plan, rust, librqbit, engine-manager, phase-5, ffi, events, mobile]
---

# OMP Фаза 5 — rust-local librqbit-адаптер + TS Engine Manager — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **Синк 2026-12-14:** план выполнен полностью (Фаза 5 завершена 2026-12-13, PR #28, owner batch 2, коммит 594224c). Device smoke stage 1+2 — выполнен (доказательства: docs/knowledge/12-Development/UniFFI TurboModule Contour.md). Чекбоксы задач 1–13 batch 2 не синхронизированы; статус выполнения ведётся мастер-планом и knowledge-доками.

**Goal:** Второй адаптер контракта `TorrentEngine` — локальный движок на librqbit 9.1.0 за существующим FFI-шевом `EngineBackend` (поверхность `RustEngine` НЕ меняется), плюс Engine Manager в TS-слое (`core/engine-manager`: выбор/fallback TOR-005) и мост событий движка в `contracts/events` (envelope). Закрыть долг Фазы 4 (device smoke этап 1 на StubEngine) и принять реальный адаптер (этап 2) на S21.

**Architecture:** Вариант (b) владельца (design doc, approved 2026-12-12): Engine Manager — в TS-слое; Rust получает чистый librqbit-адаптер. Размещение адаптера — вариант A (ADR-025 решение 1): модуль `librqbit` внутри `crates/omp-engine` под cargo-фичей `librqbit` (по умолчанию **off**), оперирует контрактными моделями (`omp_engine::models`); в `crates/omp-ffi` тонкая обёртка `LibrqbitBackend` реализует `EngineBackend` через существующие конверсии (`to_contract()` / `From<contract>`). `RustEngine::new()` под `cfg(feature = "librqbit")` создаёт librqbit-бэкенд, иначе `StubEngine` — сигнатура конструктора не меняется (checksum-guard bindings Фазы 4 остаётся зелёным). События — TS-деривация через polling (D2/D4, нулевое изменение FFI-поверхности). Engine Manager — новый пакет `core/engine-manager` (чистый TS, D3).

**Tech Stack:** Rust — librqbit `=9.1.0` (features `rust-tls`; без `http-api`: D5/ENC-3A), tokio `rt-multi-thread`; существующая поверхность uniffi 0.33.0 не меняется. TS — vitest + tsc; workspace-зависимости `@omp/torrent-engine-contracts`, `@omp/event-contracts`, `@omp/event-bus`, `@omp/diagnostics`. Никаких иных зависимостей (правило репозитория).

**Spec:** `docs/superpowers/specs/2026-12-11-rust-local-adapter-design.md` — статус `approved` (владелец, 2026-12-12). Мастер-план: `docs/superpowers/plans/2026-12-11-rust-engine-plan.md`, Фаза 5 (строки 151–160).

## Global Constraints

- TDD в каждой задаче: сначала падающий тест → реализация → зелёный прогон. Задача не считается завершённой без зафиксированного прогона верификации.
- FFI-поверхность не меняется: методы/records/errors `RustEngine`, сигнатура конструктора.
- Фича `librqbit` по умолчанию off: `cargo test`, `clippy`, CI-джоб `rust` не меняются (дизайн, таблица рисков). Новый CI-джоб `rust-librqbit` — решение плана об «опциональном шаге» (дизайн, строка 280).
- CI не ослаблять; добавление ограничено джобом `rust-librqbit` (задача 13).
- Текстовые файлы: UTF-8, без BOM, LF. Правки существующих файлов — по байтовому протоколу: диагностика → точное предложение → разрешение владельца → запись → побайтовая верификация.
- Никаких commit/push/PR без явного разрешения владельца.
- Не выдумывать результаты тестов/CI/устройств; все числа в отчёте — из реальных прогонов.
- Ограничения librqbit 9.1.0 зафиксированы в реестре отклонений (конец плана): нет `Session::start()`, нет флага sequential-download, нет per-torrent seed ratio.

## Review Focus

- [ ] Фича по умолчанию off; джоб `rust` не тянет librqbit.
- [ ] FFI-поверхность не изменилась: сигнатура `RustEngine::new()`, records, errors; bindings-guard зелёный.
- [ ] Карта состояний librqbit → `TorrentState` зафиксирована в задаче 2; недостижимость `queued`/`removed` обоснована в отчёте.
- [ ] `add_torrent` возвращает настоящий infoHash (вариант (a) дизайна + таймаут 180 с, финализирован device-замером задачи 15); placeholder-протокол StubEngine не используется.
- [ ] TOR-005: матрица policies × health покрыта тестами (задача 11); «preferred unavailable, fallback отсутствует» → `EngineError`.
- [ ] Envelope (D4): `type = torrent.engine.<EngineEvent.type>`, `source = org.omp.<engineId>`, `schemaVersion: 1`, payload — валидированный `EngineEvent`; `EventBus.publish` валидирует envelope сам, издатель не дублирует (дизайн, строка 226).
- [x] ENC-3B: init rustls-platform-verifier из Kotlin до первого HTTPS-трекера; device smoke — verifier-init либо явный DHT-only прогон (фиксируется в отчёте) — device smoke: явный DHT-only прогон (ENC-3B), 2026-12-13.
- [x] Лимиты соединений через `SessionOptions` с константами-дефолтами; значения фиксируются device-замером (задача 15) — device-замер: METADATA_TIMEOUT 10→180 s (owner batch 2); остальные константы (2/2/50) — лимиты ниже дефолтов librqbit 9.1.0, подтверждены замером без изменений.
- [ ] u64 → JS precision: string в TurboModule spec (дизайн, строка 234).
- [ ] ADR-027 (proposed → одобрение владельца → Decision Log) — D6.
- [ ] Реестр отклонений — в PR и отчёте.

## File Structure

| Файл | Действие | Ответственность |
|---|---|---|
| `core/rust/Cargo.toml` | edit | workspace-зависимости: `librqbit =9.1.0`, `tokio` |
| `core/rust/crates/omp-engine/Cargo.toml` | edit | фича `librqbit`, optional-зависимости |
| `core/rust/crates/omp-engine/src/lib.rs` | edit | `#[cfg(feature = "librqbit")] pub mod librqbit;` |
| `core/rust/crates/omp-engine/src/librqbit/mod.rs` | create | корень модуля, re-exports |
| `core/rust/crates/omp-engine/src/librqbit/state_map.rs` | create | статсы librqbit → `TorrentState`/`TorrentStatus`/`TorrentFile` |
| `core/rust/crates/omp-engine/src/librqbit/events.rs` | create | дифф снапшотов → `EngineEvent` |
| `core/rust/crates/omp-engine/src/librqbit/registry.rs` | create | infoHash → id librqbit |
| `core/rust/crates/omp-engine/src/librqbit/error.rs` | create | `EngineFailure` ↔ `EngineErrorCode` |
| `core/rust/crates/omp-engine/src/librqbit/engine.rs` | create | `LibrqbitEngine`: lifecycle + `Api` + torrent-операции |
| `core/rust/crates/omp-ffi/Cargo.toml` | edit | фича-проброс `librqbit = ["omp-engine/librqbit"]` |
| `core/rust/crates/omp-ffi/src/librqbit_backend.rs` | create | `LibrqbitBackend`: обёртка `EngineBackend` + маппинг ошибок |
| `core/rust/crates/omp-ffi/src/api.rs` | edit | swap бэкенда в `new()` под `cfg` |
| `core/rust/crates/omp-ffi/tests/librqbit_engine.rs` | create | parity-тесты с `tests/stub_engine.rs` |
| `core/engine-manager/` | create | пакет: модели, EngineManager, event bridge |
| `.github/workflows/ci.yml` | edit | джоб `rust-librqbit` |
| `docs/knowledge/11-ADR/ADR-027 Engine Manager Placement.md` | create | ADR (proposed → approved) |
| `docs/knowledge/` (Module-доки) | create | шаблон Module: librqbit-адаптер, engine-manager |
| `apps/mobile/src/platform/torrent-engine/` | create | TurboModule spec + FFI-адаптер (задача 14) |
| `apps/mobile/src/app/` | edit | composition root: wiring EngineManager + EventBus (задача 14) |

## Task 1 — Cargo-фича `librqbit` + pinned-зависимости

**Files:** `core/rust/Cargo.toml` (edit), `core/rust/crates/omp-engine/Cargo.toml` (edit), `core/rust/crates/omp-ffi/Cargo.toml` (edit).

**Interfaces:**

```toml
# core/rust/Cargo.toml — новая секция [workspace.dependencies]
librqbit = { version = "=9.1.0", default-features = false, features = ["rust-tls"] }
tokio = { version = "1", features = ["rt-multi-thread"] }

# crates/omp-engine/Cargo.toml
[features]
librqbit = ["dep:librqbit", "dep:tokio"]

[dependencies]
librqbit = { workspace = true, optional = true }
tokio = { workspace = true, optional = true }

# crates/omp-ffi/Cargo.toml
[features]
librqbit = ["omp-engine/librqbit"]
```

Обоснование пина: device-верифицированный набор spike `core/rust/spikes/rqbit-android/Cargo.toml` (`=9.1.0`); `http-api`/`tracing-subscriber-utils` НЕ включаются (D5: в Фазе 5 HTTP API нет; ENC-3A не затрагивается); `rust-tls` = rustls, без OpenSSL. `tokio` — транзитивно через librqbit, но свой runtime нужен адаптеру, поэтому workspace-pin.

Шаги:
- [ ] В `core/rust/Cargo.toml` добавить секцию `[workspace.dependencies]` (сейчас её нет).
- [ ] В omp-engine — фича + optional-зависимости; в omp-ffi — фича-проброс.
- [ ] License-комментарии в обоих Cargo.toml дополнить: librqbit/tokio — MIT/Apache-2.0 (позиция ADR-025 решение 5), обоснование — ссылка на этот план и дизайн-док.

**Verification:**
- [ ] `cargo check -p omp-engine` (фича off — librqbit в дереве нет).
- [ ] `cargo check -p omp-engine --features librqbit` (компилируется; `Cargo.lock` обновляется — коммитится по правилу toolchain-pin).
- [ ] `cargo check -p omp-ffi --features librqbit`.
- [ ] `cargo test -p omp-engine -p omp-ffi` — зелёные без изменений (дефолт off).

## Task 2 — Карта состояний librqbit → контракт + тип ошибки

**Files:** `core/rust/crates/omp-engine/src/librqbit/mod.rs` (create), `state_map.rs` (create), `error.rs` (create), `core/rust/crates/omp-engine/src/lib.rs` (edit: `#[cfg(feature = "librqbit")] pub mod librqbit;`).

**Interfaces:**

```rust
// error.rs — внутренняя ошибка адаптера; использует ТОЛЬКО контрактный
// EngineErrorCode (направление зависимости omp-ffi → omp-engine не ломается).
// Маппинг EngineFailure → FfiError выполняется на стороне omp-ffi (задача 7).
pub struct EngineFailure { pub code: EngineErrorCode, pub message: String }

impl EngineFailure {
    pub fn not_found(msg: impl Into<String>) -> Self;
    pub fn invalid_input(msg: impl Into<String>) -> Self;
    pub fn io(msg: impl Into<String>) -> Self;
    pub fn network(msg: impl Into<String>) -> Self;
    pub fn engine_stopped(msg: impl Into<String>) -> Self;
    pub fn unknown(msg: impl Into<String>) -> Self;
}

// state_map.rs
pub fn map_state(stats: &TorrentStats) -> TorrentState;

pub fn to_torrent_status(
    details: &TorrentDetailsResponse,
    stats: &TorrentStats,
) -> Result<TorrentStatus, EngineFailure>;
```

Таблица маппинга фиксируется здесь (дизайн, строки 118–120: «таблица фиксируется в задаче реализации»):

| Приоритет | Условие (librqbit `TorrentStats`) | Контрактный `TorrentState` |
|---|---|---|
| 1 | `stats.error.is_some()` или state `Error` | `error` |
| 2 | state `Paused` или `Initializing { paused: true }` | `paused` |
| 3 | `stats.finished` | `seeding` |
| 4 | `Initializing { paused: false }`, `total_bytes > 0` | `checking` |
| 5 | `Initializing { paused: false }`, `total_bytes == 0` | `metadata` |
| 6 | state `Live` | `downloading` (rate 0 — ожидание пиров) |

`queued` и `removed` из статсов librqbit 9.1.0 недостижимы: новый torrent до метаданных — `metadata`; удалённый torrent просто отсутствует в списке. Оба факта — в отчёт (не ошибка, а непокрытые движком состояния контракта).

Правила `to_torrent_status`: `infoHash` = `details.info_hash` (lowercase hex40); `name` = `details.name`, иначе basename `output_folder`, иначе хэш; `progress` = `progress_bytes / total_bytes` (0 при `total_bytes == 0`), clamp 0..=1; rates = скорости `stats.live` (`Speed::as_bytes()`), иначе 0; `totalSizeBytes`/`progressBytes` из `stats`; `files` = `details.files` → `TorrentFile { index, path: components.join("/"), sizeBytes: length, progress: file_progress[i] / length }` (0 при `length == 0`); файлы отсутствуют → пустой vec. Итог прогоняется через `TorrentStatus::validate()`; ошибка → `EngineFailure::invalid_input` (нарушение внутренней инвариантности, не ввода пользователя).

Шаги (TDD):
- [ ] Сначала тесты `error.rs`: каждый helper → верный `EngineErrorCode` + message passthrough.
- [ ] Сначала тесты в `state_map.rs` (`#[cfg(test)]`, под фичей): все 6 строк таблицы + `to_torrent_status` на синтетических `TorrentStats`/`TorrentDetailsResponse` (поля pub — конструируются напрямую); clamp progress; progress файлов; провал validate → `EngineFailure`.
- [ ] Прогон: red (модуля нет / функции не реализованы).
- [ ] Реализация `EngineFailure`, `map_state` / `to_torrent_status`.
- [ ] Прогон: green.

**Verification:** `cargo test -p omp-engine --features librqbit` (error + state_map) — green; `cargo clippy -p omp-engine --features librqbit --all-targets -- -D warnings` — green.

## Task 3 — Деривация событий (дифф снапшотов)

**Files:** `core/rust/crates/omp-engine/src/librqbit/events.rs` (create).

**Interfaces:**

```rust
pub fn derive_events(
    prev: &[TorrentStatus],
    curr: &[TorrentStatus],
) -> Vec<EngineEvent>;
```

Правила (чистая функция; TS-мост задачи 12 зеркалирует их — комментарии в обоих файлах ссылаются друг на друга):
- хэш ∈ curr, ∉ prev → `TorrentAdded { infoHash, name }`;
- хэш ∈ оба, `curr.progress >= 1.0 && prev.progress < 1.0` → `TorrentCompleted { infoHash, name }` (completed выводится из финального состояния, а не из перехода — дизайн, строка 219);
- хэш ∈ оба, `curr.progress > prev.progress` и не completed → `TorrentProgress { infoHash, progress, downloadRateBps: curr.download_rate_bps }`;
- хэш ∈ prev, ∉ curr — события нет (в контракте нет события удаления);
- порядок: сначала все `TorrentAdded`, затем per-curr progress/completed.

`EngineStopped` здесь НЕ деривируется — его эмитит мост жизненного цикла (задача 12).

Шаги (TDD):
- [ ] Тесты: empty→empty; added; рост progress; равенство → нет событий; переход в completed; несколько torrent'ов; порядок выдачи.
- [ ] Red → реализация → green.

**Verification:** `cargo test -p omp-engine --features librqbit events` — green.

## Task 4 — Реестр infoHash → id

**Files:** `core/rust/crates/omp-engine/src/librqbit/registry.rs` (create).

**Interfaces:**

```rust
pub struct HashRegistry(HashMap<String, usize>); // infoHash -> id librqbit

impl HashRegistry {
    /// Ключи — lowercase hex; rebuild из `api_torrent_list` на каждую
    /// list/status-операцию (N мал — стоимость приемлемая, отметить в комментарии).
    pub fn from_list(torrents: &[TorrentDetailsResponse]) -> Self;
    pub fn get(&self, info_hash: &str) -> Option<usize>;
}
```

Реестр избегает парсинга `Id20` и работает с fastresume (id могут меняться между сессиями; хэш стабилен). Дубли хэшей внутри одной сессии невозможны (одинаковый infoHash = один torrent); `from_list` — last-write-wins, покрыть тестом.

Шаги (TDD):
- [ ] Тесты: from_list/get/miss; lowercase-ключи; дубли (last-write-wins).
- [ ] Red → реализация → green.

**Verification:** `cargo test -p omp-engine --features librqbit registry` — green.

## Task 5 — `LibrqbitEngine`: жизненный цикл

**Files:** `core/rust/crates/omp-engine/src/librqbit/engine.rs` (create); `mod.rs` (edit: реэкспорт).

**Interfaces:**

```rust
pub struct LibrqbitEngineConfig { pub data_dir: String, pub downloads_dir: String }

pub struct LibrqbitEngine {
    runtime: tokio::runtime::Runtime,   // multi-thread (spike-паттерн)
    inner: Mutex<EngineInner>,
}

impl LibrqbitEngine {
    pub fn new() -> Self;                                   // без сессии; Stopped
    pub fn initialize(&self, config: LibrqbitEngineConfig) -> Result<(), EngineFailure>;
    pub fn start(&self) -> Result<(), EngineFailure>;
    pub fn stop(&self) -> Result<(), EngineFailure>;
    pub fn engine_status(&self) -> EngineStatus;            // никогда не падает
}
```

Жизненный цикл (parity с `StubEngine`; правила из `tests/stub_engine.rs`):

- `initialize`: пустые `data_dir`/`downloads_dir` → `InvalidInput`; ошибка `create_dir_all` → `IoError`; конфигурация сохранена; состояние `Initializing`. **Без сессии здесь** (отклонение D-1: формулировка дизайна строка 108 говорит о создании Session в `initialize`; у librqbit 9.1.0 нет `Session::start()`, а сетевая активность до `start()` неприемлема — сессия создаётся в `start()`).
- `start`: ни разу не initialized → `InvalidInput`; уже `Ready` → `InvalidInput`; иначе создать сессию: `runtime.block_on(Session::new_with_opts(opts))` + `Api::new(session, None, None)` (in-process, D5); состояние `Ready`. `SessionOptions`: `download_dir` = config.downloads_dir; `dht: Some(DhtSessionConfig { config_filename: Some(<data_dir>/dht.json), ..Default::default() })` — явный DHT-конфиг обязателен (Android HOME резолвится в read-only `/`); `persistence: Some(SessionPersistenceConfig::Json(...))` c файлами в `data_dir` (fastresume); `fastresume: true`; лимиты — константы (ниже). Ошибка создания → состояние `Error` + `IoError` с message.
- `stop`: не `Ready` → `EngineStopped`; `block_on(session.stop())`; drop session handle; состояние `Stopped`; конфигурация сохранена. Повторный `start` после `stop` пересоздаёт сессию (fastresume восстанавливает состояние) — сессия librqbit после `stop()` не возобновляется.
- Torrent-операции вне `Ready` → `EngineStopped` (guard-helper использует задача 6).
- `engine_status`: состояние + `message` (в состоянии `Error` — message последней ошибки).

Константы-дефолты лимитов (митигция CPU 90–98%, дизайн строки 124–126): `concurrent_init_limit`, `runtime_worker_threads`, лимиты соединений через `SessionOptions.connect` — значения provisional; **фиксируются device-замером в задаче 15** (итог — в отчёт; spike-ориентир: CPU ~90–98% одного ядра, RAM ~38 MB).

Шаги (TDD):
- [ ] Тесты (host, feature-gated, БЕЗ сети: в тестовом профиле `dht: None` — тестовый флаг конструктора или инъекция `SessionOptions`): parity жизненного цикла — `new` → `Stopped`; пустые директории → `InvalidInput`; `initialize` → `Initializing`; `start` → `Ready`; `stop` → `Stopped`; рестарт → `Ready`; операции до initialize → `InvalidInput`/`EngineStopped`; `engine_status` никогда не падает; повторный `start` из `Ready` → `InvalidInput`. Временные директории — `std::env::temp_dir()` + уникальный суффикс (новые зависимости не добавляем).
- [ ] Red → реализация → green.

**Verification:** `cargo test -p omp-engine --features librqbit engine` — green; `cargo clippy -p omp-engine --features librqbit --all-targets -- -D warnings` — green.

## Task 6 — Torrent-операции

**Files:** `engine.rs` (продолжение).

**Interfaces:**

```rust
impl LibrqbitEngine {
    pub fn add_torrent(&self, request: &AddTorrentRequest) -> Result<String, EngineFailure>;
    pub fn list_torrents(&self) -> Result<Vec<TorrentStatus>, EngineFailure>;
    pub fn torrent_status(&self, info_hash: &str) -> Result<TorrentStatus, EngineFailure>;
}
```

`add_torrent` (дизайн, строки 112–136):

1. `request.validate()` → `InvalidInput` при ошибке.
2. Источник: `uri` — существующий локальный `.torrent`-файл → прочитать байты → `AddTorrent::from_bytes`; иначе → `AddTorrent::from_url(uri)` (magnet/http(s)/path).
3. `block_on(api.api_add_torrent(add, Some(librqbit::AddTorrentOptions { output_folder: Some(request.save_path), ..Default::default() })))`. Контрактные `options` (`seedRatio`/`sequential`/`initialSeeding`) per-torrent аналогов в librqbit 9.1.0 не имеют — отклонения D-2/D-3: поля контракта сохраняются, маппинг документируется.
4. infoHash (вариант (a) дизайна): `response.details.info_hash` — у magnet btih парсится синхронно, хэш доступен сразу; если пуст — poll `api_torrent_details` до `METADATA_TIMEOUT = 180s` (финализировано device-замером задачи 15); всё ещё неизвестен → `EngineFailure::unknown("infoHash metadata not received within 180s")`. Возвращается хэш движка (настоящий); если `request.infoHash` задан и не совпадает → `InvalidInput` («infoHash не соответствует torrent»).
5. `AlreadyManaged` → `InvalidInput("duplicate infoHash")` (parity StubEngine).
6. Рефреш реестра; возврат хэша.

`list_torrents`: `api_torrent_list` → по каждому torrent `api_torrent_details` (stats + files; N+1 — N мал, отметить в комментарии) → `to_torrent_status` (задача 2). `torrent_status`: реестр (задача 4) → `NotFound` при отсутствии; иначе details → статус.

Шаги (TDD):
- [ ] Тесты (offline, feature-gated): add magnet с известным btih → настоящий хэш, состояние `metadata`/`checking`; add `.torrent`-байты; list содержит добавленный; неизвестный хэш → `NotFound`; дубликат → `InvalidInput`; операция при остановленном движке → `EngineStopped`; невалидный запрос → `InvalidInput`.
- [ ] Red → реализация → green.

**Verification:** `cargo test -p omp-engine --features librqbit` — все green.

## Task 7 — `LibrqbitBackend`: FFI-обёртка

**Files:** `core/rust/crates/omp-ffi/src/librqbit_backend.rs` (create); `core/rust/crates/omp-ffi/src/lib.rs` (edit: `#[cfg(feature = "librqbit")] mod/publish librqbit_backend;`).

**Interfaces:**

```rust
#[cfg(feature = "librqbit")]
pub struct LibrqbitBackend(LibrqbitEngine);

#[cfg(feature = "librqbit")]
impl EngineBackend for LibrqbitBackend { /* 7 методов трейта */ }

#[cfg(feature = "librqbit")]
fn ffi_error(e: EngineFailure) -> FfiError; // полный match по 6 кодам EngineErrorCode
```

Конверсии: FFI `EngineConfig` → `LibrqbitEngineConfig` (поля `data_dir`/`downloads_dir`; `initialize` переиспользует контрактную валидацию через существующие правила StubEngine-паритета); `AddTorrentRequest::to_contract()` → `engine.add_torrent(&contract)`; контрактные результаты → FFI-типы через существующие `From`-impls (`TorrentStatus`, `TorrentFile`, `EngineStatus`); `EngineFailure.code` → вариант `FfiError` (полный match, 6-arm; тест таблицы маппинга).

Шаги (TDD):
- [ ] Тесты: таблица маппинга ошибок (каждый `EngineErrorCode` → свой вариант `FfiError`); обёртка: initialize с пустой директорией → `InvalidInput`; `engine_status` до initialize → `Stopped`.
- [ ] Red → реализация → green.

**Verification:** `cargo test -p omp-ffi --features librqbit` — green; `cargo test -p omp-ffi` (off) — green без изменений.

## Task 8 — Swap бэкенда в `RustEngine::new()`

**Files:** `core/rust/crates/omp-ffi/src/api.rs` (edit).

```rust
#[cfg(feature = "librqbit")]
pub fn new() -> Arc<Self> { /* LibrqbitBackend::default() */ }

#[cfg(not(feature = "librqbit"))]
pub fn new() -> Arc<Self> { /* StubEngine::new() — как сейчас */ }
```

Сигнатура НЕ меняется (правило ADR-026; checksum-guard bindings Фазы 4). Doc-комментарий обновить честно: дефолтный бэкенд зависит от build-фичи. `use`-ы под `cfg`.

Шаги:
- [ ] Swap под `cfg` + doc-комментарий.
- [ ] `cargo test -p omp-ffi` (off) и `cargo test -p omp-ffi --features librqbit` — green.
- [ ] Bindings-guard Фазы 4: сгенерированные bindings не изменились (поверхность та же) — прогнать процедуру верификации bindings из плана Фазы 4 / `core/rust/bindings/README.md`; результат — в отчёт.

**Verification:** обе конфигурации green; bindings-guard green.

## Task 9 — Parity-тесты `tests/librqbit_engine.rs`

**Files:** `core/rust/crates/omp-ffi/tests/librqbit_engine.rs` (create).

Зеркало структуры `tests/stub_engine.rs` для реального бэкенда (`#![cfg(feature = "librqbit")]`): полный lifecycle `RustEngine` (UniFFI-объект) в конфигурации с фичей: initialize → start → add(magnet) → list → status → stop; guard'ы (операции вне `Ready` → `EngineStopped`); дубликат → `InvalidInput`; неизвестный хэш → `NotFound`; `engine_status` никогда не падает. Magnet с фиксированным валидным btih (offline; метаданные во время теста не качаются).

Шаги:
- [ ] Написать тесты (red на недостающих частях обёртки/движка).
- [ ] Починить обёртку/движок при необходимости.
- [ ] Green.

**Verification:** `cargo test -p omp-ffi --features librqbit` — green; `cargo test -p omp-ffi` (off) — green без изменений.

## Task 10 — Пакет `core/engine-manager`: scaffold + модели TOR-005

**Files:** `core/engine-manager/package.json`, `core/engine-manager/tsconfig.json`, `core/engine-manager/src/index.ts`, `core/engine-manager/src/types.ts`, `core/engine-manager/src/types.test.ts`, `core/engine-manager/README.md` (create).

`package.json` — зеркало `core/event-bus/package.json`: имя `@omp/engine-manager`, `type: module`, main/types/exports на `dist/`, scripts `build`/`typecheck`/`test` (`vitest run`); зависимости: `@omp/torrent-engine-contracts`, `@omp/event-contracts`, `@omp/event-bus`, `@omp/diagnostics` (все `workspace:*`; дизайн, строки 149–150). `tsconfig.json` — extends `../../tsconfig.base.json` как у event-bus. `pnpm-workspace.yaml` уже включает `core/*` (проверено) — правок не требует.

`src/types.ts` — TS-модели TOR-005: re-export сгенерированных типов `@omp/torrent-engine-contracts` (`EngineKind`, `EngineCapabilities`, `EngineHealth`, `EngineHealthStatus`, `EngineFallbackPolicy`, `EngineManagerConfig`, `EngineStatus`, `TorrentStatus`, `AddTorrentRequest`, `EngineEvent`, `EngineError`) + hand-written суррогаты:

```ts
// TS-зеркало FFI EngineConfig (data_dir/downloads_dir); FFI-адаптер задачи 14
// маппит его в TurboModule-spec.
export interface EngineConfigTs {
  dataDir: string;
  downloadsDir: string;
}

// Дизайн-строки 160–172: async-интерфейс адаптера (TS-слой асинхронен по природе RN;
// sync-first ограничение — про FFI/Rust-границу).
export interface TorrentEngineAdapter {
  readonly engineId: string;
  capabilities(): Promise<EngineCapabilities>;
  health(): Promise<EngineHealth>;
  initialize(config: EngineConfigTs): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
  addTorrent(request: AddTorrentRequest): Promise<string>; // infoHash
  listTorrents(): Promise<TorrentStatus[]>;
  getTorrentStatus(infoHash: string): Promise<TorrentStatus>;
  getEngineStatus(): Promise<EngineStatus>;
  dispose(): Promise<void>;
}

export function isValidEngineId(id: string): boolean; // ^[a-z0-9]+(-[a-z0-9]+)*$ (зеркало Rust Validate)

// Дизайн-строки 191–192: EngineStatus.state — источник истины для health.
export function deriveHealth(status: EngineStatus, engineId: string): EngineHealth;
// ready → healthy; initializing → degraded; stopped/error → unavailable + message
```

Шаги (TDD):
- [ ] Тесты `types.test.ts`: engineId valid/invalid (паттерн); `deriveHealth` для всех 4 состояний + message; сборка пакета.
- [ ] Red → scaffold + реализация → green.

**Verification:** `pnpm --filter @omp/engine-manager build` + `pnpm --filter @omp/engine-manager test` — green; `pnpm -r typecheck` — green (новый пакет подхватывается автоматически).

## Task 11 — `EngineManager`: выбор/fallback (TOR-005)

**Files:** `core/engine-manager/src/engine-manager.ts`, `core/engine-manager/src/engine-manager.test.ts` (create); `src/index.ts` (edit: export).

**Interfaces:**

```ts
export class EngineManager {
  constructor(
    config: EngineManagerConfig,
    deps?: { logger?: Logger; errorRecorder?: ErrorRecorder },
  );
  register(adapter: TorrentEngineAdapter): void; // дубль engineId → ошибка регистрации
  unregister(engineId: string): void;
  activeEngineId(): string | null;
  select(): Promise<TorrentEngineAdapter>;       // TOR-005
  health(engineId?: string): Promise<EngineHealth>;
  refresh(): Promise<void>;                      // обновить health всех зарегистрированных
}
```

Правила выбора (дизайн, строки 182–197):

- `prefer-network` / `prefer-local`: primary = движок, соответствующий предпочтению политики; `health.status` = `unavailable` ИЛИ `degraded` → fallbackEngine (если зарегистрирован);
- `network-only` / `local-only`: второй движок не используется вовсе; primary недоступен → `EngineError` (`engine_stopped`/`unknown`, `retryable: true`);
- «preferred unavailable, fallback отсутствует» → `EngineError` (production-v1: зарегистрирован только rust-local — менеджер корректно деградирует);
- ошибки адаптеров нормализуются в контрактный `EngineError` (code/retryable/message);
- health деривируется из `EngineStatus.state` через `deriveHealth` (задача 10); `refresh()` обновляет health всех зарегистрированных адаптеров.

Тесты (vitest; `FakeEngine` — оба движка, дизайн строки 194–197; network-адаптер в Фазе 5 НЕ реализуется): полная матрица policies × health (4 политики × healthy/degraded/unavailable); unregister активного → переполнение; дубль-регистрация; валидация конфигурации (`validateEngineManagerConfig` из `@omp/torrent-engine-contracts`).

Шаги (TDD):
- [ ] Тесты (red) → реализация → green.

**Verification:** `pnpm --filter @omp/engine-manager test` — green.

## Task 12 — Мост событий: polling → envelope

**Files:** `core/engine-manager/src/event-bridge.ts`, `core/engine-manager/src/event-bridge.test.ts` (create); `src/index.ts` (edit: export).

**Interfaces:**

```ts
export interface EventBridgeDeps {
  engineId: string;
  adapter: TorrentEngineAdapter;
  eventBus: EventBus;
  intervalMs?: number;   // default 1500 (дизайн: ~1–2 с, настраиваемый)
  now?: () => Date;      // инъекция для тестов
}

export function createEventBridge(deps: EventBridgeDeps): {
  start(): void;
  stop(): void;
  pollOnce(): Promise<void>;
};
```

Правила (дизайн §3.3, вариант A — TS-деривация):

- `pollOnce`: `adapter.listTorrents()` + `adapter.getEngineStatus()`;
- дифф против предыдущего снапшота — те же правила, что Rust `derive_events` (задача 3; комментарии в обоих файлах ссылаются друг на друга): added / progress / completed; completed выводится из финального состояния (progress ≥ 1.0), а не из перехода;
- переход состояния движка ready → stopped → `EngineStopped` (один раз на переход);
- envelope (D4): `{ type: \`torrent.engine.${event.type}\`, schemaVersion: 1, source: \`org.omp.${engineId}\`, timestamp: now().toISOString(), id: crypto.randomUUID(), payload: event }`;
- payload валидируется `validateEngineEvent(event)` (из `@omp/torrent-engine-contracts`) ДО упаковки; невалидный payload → `logger.error` + diagnostics, не публикуем;
- валидацию envelope НЕ дублируем — `EventBus.publish` валидирует сам (дизайн, строка 226);
- `start()` — `setInterval` + немедленный `pollOnce`; `stop()` — очистка интервала; ошибка poll → диагностика, мост не падает.

Тесты: фиксированная последовательность fake-адаптера — added → progress → completed → stopped; формат envelope (type/source/schemaVersion/timestamp/uuid); невалидный payload не публикуется; ошибка poll не роняет мост; `stop()` прекращает поллинг.

Шаги (TDD):
- [ ] Тесты (red) → реализация → green.

**Verification:** `pnpm --filter @omp/engine-manager test` — green; `pnpm -r test` — green.

## Task 13 — CI-джоб `rust-librqbit` + ADR-027 + Module-доки + security-ревю

**Files:** `.github/workflows/ci.yml` (edit), `docs/knowledge/11-ADR/ADR-027 Engine Manager Placement.md` (create), `docs/knowledge/11-ADR/Decision Log.md` (edit — ПОСЛЕ одобрения владельца), Module-доки в `docs/knowledge/` (create), мастер-план (edit — чекбоксы Фазы 5 по завершении).

**CI** (решение плана об «опциональном шаге», дизайн строка 280): новый джоб `rust-librqbit` (ubuntu-latest, зеркало джобы `rust`: toolchain, cargo-cache):

```yaml
rust-librqbit:
  runs-on: ubuntu-latest
  steps:
    # checkout + rustup toolchain 1.100.1 + cache (как у джобы rust)
    - name: Clippy (librqbit)
      working-directory: core/rust
      run: cargo clippy -p omp-engine -p omp-ffi --features librqbit --all-targets -- -D warnings
    - name: Test (librqbit)
      working-directory: core/rust
      run: cargo test -p omp-engine -p omp-ffi --features librqbit
```

Джоба `rust` НЕ меняется (фича off — librqbit не тянется). CI не ослабляем.

**ADR-027** (D6): «Engine Manager Placement» — контекст (гибрид-аудит: слой «новый, в репозитории не проектированный»; manager-модели заложены в контракте Фазы 1 именно под реализацию), решение (вариант (b): manager в TS-слое, пакет `core/engine-manager`; Rust — чистый librqbit-адаптер), альтернативы (A/B внутри TS; manager в Rust), последствия. Формат — по шаблону существующих ADR (`docs/knowledge/11-ADR/`). Статус `proposed` → **одобрение владельца** → `approved` + запись в Decision Log (architecture-checks проверяет целостность Decision Log; без одобрения владельца Decision Log НЕ трогаем).

**Module-доки** (правило AGENTS.md: новые модули — по шаблону Module): два документа — «librqbit-адаптер» (omp-engine/omp-ffi: размещение, фича, lifecycle, карта состояний, отклонения) и «engine-manager» (интерфейсы, TOR-005-политики, event bridge, ENC-3B). Ссылки с Dashboard — по требованиям шаблона.

**Security-ревю** (дизайн §4; критерий выхода): чек-лист в описание PR — нет HTTP API (D5) → нет loopback/auth-поверхности; секретов в Фазе 5 нет; лимиты соединений — константы (фиксируются задачей 15); u64→JS precision — string в spec (задача 14); ENC-3B — verifier-init до первого HTTPS-трекера. Security-раздел отразить в Module-доках.

Шаги:
- [ ] Джоб `rust-librqbit` в ci.yml; локальная верификация команд джобы на хосте (push — только с разрешения владельца).
- [ ] Черновик ADR-027 (proposed) → запросить одобрение владельца → Decision Log.
- [ ] Module-доки.
- [ ] Security-чек-лист в черновик описания PR.

**Verification:** `node tools/ci/architecture-checks.mjs` — green; локальные `cargo clippy/test --features librqbit` — green.

## Task 14 — TurboModule-миграция + composition root

**Files:** `apps/mobile/src/platform/torrent-engine/` (create: TS Codegen spec + FFI-адаптер, реализующий `TorrentEngineAdapter`), Android-часть `apps/mobile` (edit: source set, gradle-зависимости, jniLibs), `apps/mobile/src/app/` (edit: composition root), `core/rust/bindings/turbomodule/OmpTorrentEngineModule.kt` (миграция по README).

По `core/rust/bindings/turbomodule/README.md` (migration path) и дизайну §3.4:

1. TurboModule Codegen spec (TS, New Architecture, RN 0.89): u64-поля (`downloadRateBps`, `uploadRateBps`, `totalSizeBytes`, `progressBytes`, `sizeBytes`) → **string** в spec (митигция потери точности JS > 2^53 — документированная ловушка, дизайн строка 234); enum'ы → wire-строки (kebab-case).
2. Миграция staging-обёртки `OmpTorrentEngineModule` в базу `NativeModule` (`reactContext`); generated bindings `omp_ffi.kt` включить в compilation unit (source set с `core/rust/bindings/kotlin/` — CodeRabbit PR #25 thread 6).
3. Gradle-зависимости (floors по ADR-026 решение 4): `net.java.dev.jna:jna:<v>@aar` (≥ 5.12.0 — AAR содержит ARM64 `libjnidispatch.so`; thread 7); kotlinx-coroutines НЕ добавляем (sync-first).
4. `libomp_ffi.so` (arm64-v8a) в `jniLibs/` — сборка `pwsh -File core/rust/build-android-ffi.ps1`; размер зафиксировать в отчёте (StubEngine-конфигурация: 0.67 MB; с librqbit-фичей изменится).
5. ENC-3B: platform-verifier init в Kotlin-bootstrap до первого HTTPS-вызова — требование этапа 2 device smoke (задача 15); этап 1 (StubEngine) не требует.
6. Composition root (`apps/mobile/src/app/`): wiring EngineManager + EventBus + FFI-адаптер; production-v1: зарегистрирован rust-local; feature-off сборка → StubEngine.

Шаги:
- [x] Spec + FFI-адаптер + миграция обёртки; `pnpm --filter @omp/mobile typecheck` — green (выполнено; доказательства — UniFFI TurboModule Contour.md, обновление 2026-12-13: компиляция Kotlin, загрузка .so, JNI-вызовы верифицированы).
- [x] Gradle-сборка: `apps/mobile/android` — `.\gradlew.bat assembleDebug` — green (результат — реальный, в отчёт).
- [x] Composition root wired; `pnpm -r typecheck` + `pnpm -r test` — green.

**Verification:** typecheck/test green; gradle assembleDebug green (реальный прогон; device-проверка — задача 15).

## Task 15 — Device smoke S21 (два этапа) + финальная верификация + PR

**Files:** константы лимитов в `engine.rs` (фиксируются замером); отчёт = описание PR.

**Этап 1** (приёмка FFI-контура, ADR-026 решение 3; feature off — StubEngine): сборка APK (`build-android-ffi.ps1` + gradle), установка на S21, crash-free `initialize/start/add(magnet)/list/status/stop` через RN; результаты — честно, в отчёт.

**Этап 2** (реальный адаптер; feature-on сборка): ENC-3B — либо verifier-init, либо явный DHT-only прогон (зафиксировать в отчёте); add magnet → DHT download → статусы → fastresume после рестарта (дизайн, строка 250); замер CPU/RAM → фиксация констант лимитов (дизайн строки 124–126; spike-ориентиры: CPU ~90–98% одного ядра, RAM ~38 MB). Провал любого этапа — остановка, отчёт владельцу (D7).

**Финальная верификация** (все задачи завершены):

- [x] `cargo fmt --check`; `cargo clippy --all-targets -- -D warnings`; `cargo test`; `cargo test --features librqbit` (workspace `core/rust`).
- [x] `pnpm install --frozen-lockfile`; `pnpm lint`; `pnpm build`; `pnpm typecheck`; `pnpm test` (`pnpm -r` подхватывает `core/engine-manager` автоматически).
- [x] `node tools/ci/architecture-checks.mjs` — green.
- [x] Bindings-guard (задача 8) — green.
- [x] Описание PR: цель, задачи, РЕАЛЬНЫЕ результаты верификации, реестр отклонений, security-чек-лист, отчёт двухэтапного smoke. Push/PR — только с явного разрешения владельца; далее цикл CodeRabbit по политике (все findings любой severity; ответы на thread'ах — на английском, с ссылка на коммит). (выполнено при приёмке Фазы 5; CI green; отчёт = описание PR)

**Verification:** все команды выше — green; реальные выводы — в отчёт (без выдуманных результатов).

## Exit criteria (мастер-план, строка 160)

| Критерий | Покрытие задачами |
|---|---|
| TOR-016 (контракт локального движка) покрыт тестами | Задачи 2–9 (Rust) + CI-джоб `rust-librqbit` |
| TOR-005 (выбор/fallback) покрыт тестами | Задача 11 |
| Contract-тесты зелёные | Задачи 10–12 (`pnpm -r test`); пакеты контрактов не меняются |
| Security-ревю | Задача 13 (чек-лист) + задача 15 (ENC-3B, лимиты) |
| Device smoke S21, два этапа (D7) | Задача 15 |

## Реестр отклонений (фиксируется планом; в PR и отчёт)

| # | Отклонение | Обоснование |
|---|---|---|
| D-1 | Сессия создаётся в `start()`, а не в `initialize` (формулировка дизайна, строка 108) | У librqbit 9.1.0 нет `Session::start()`; сетевая активность между `initialize` и `start` неприемлема; parity lifecycle с StubEngine |
| D-2 | Контрактный `sequential` не применяется | У librqbit 9.1.0 нет флага (documented deviation spike-отчёта; stream-aware prioritization — отдельная будущая задача) |
| D-3 | `seedRatio`/`initialSeeding` не применяются per-torrent | В librqbit 9.1.0 Api нет аналогов; поля контракта сохраняются |
| D-4 | Состояния `queued`/`removed` недостижимы из движка | Не деривируются из статсов librqbit; обоснование в таблице задачи 2 |
| D-5 | infoHash — вариант (a) дизайна: хэш движка из add-ответа + таймаут METADATA_TIMEOUT (180 с — финализирован device-замером) | У magnet/.torrent btih парсится синхронно; финальная фиксация — device smoke 2026-12-13 (дизайн, строки 128–136) |
