# OMP Rust FFI-контур — Фаза 4, часть 1 (UniFFI bindings + TurboModule-обёртка) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ввести FFI-контур `core/rust/crates/omp-ffi` (UniFFI 0.33.0 proc-macros, sync-first контракт init/start/stop + add/list/status по моделям Фазы 1), сгенерировать Kotlin bindings, написать hand-written TurboModule-обёртку (staging) и документ-итог «UniFFI ≠ TurboModules + ловушки» (R1-дока, ADR-026 решение 3).

**Architecture:** `omp-ffi` зависит от `omp-engine` (модели контракта) и определяет FFI-зеркала моделей (`uniffi::Record`/`Enum`), trait `EngineBackend` и in-memory `StubEngine` (librqbit-адаптер — Фаза 5 плана). UniFFI-объект `RustEngine` экспонирует sync-first методы; Kotlin bindings генерируются `uniffi-bindgen` 0.33.0 и коммитятся; hand-written TurboModule-обёртка — staging-источник (компиляция и device-смoke — после появления `apps/mobile`, hard prerequisite по ADR-026 решение 6).

**Tech Stack:** Rust 1.100.1 (edition 2024), UniFFI 0.33.0 (MPL-2.0, proc-macros — ADR-025 решение 3), NDK 28.2.13676358 (aarch64-linux-android), Kotlin/JNA (generated bindings; JNA ≥ 5.12.0 — ADR-026 решение 4).

**Spec:** `docs/knowledge/11-ADR/ADR-026 Mobile FFI Contour.md` (approved), `docs/knowledge/11-ADR/ADR-025 Rust Core Stack.md`, трек-план `docs/superpowers/plans/2026-12-11-rust-engine-plan.md` §Фаза 4, `docs/knowledge/03-Core/Rust Core.md`.

## Global Constraints

- UniFFI пин **0.33.0** (ADR-025 решение 3; max stable на crates.io проверено 2026-12-11); стиль — **proc-macros**, не UDL.
- **Sync-first FFI:** никаких async/tokio/callback-протоколов (ADR-025 решение 6, ADR-026 решение 2, R-2). События `EngineEvent` — не в минимальном контракте.
- Типы FFI — 1:1 зеркала моделей контракта `contracts/torrent-engine` (Schema-first, ADR-011 D2); валидация на FFI-границе переиспользует `omp_engine::models::Validate`.
- Toolchain pin 1.100.1, edition 2024, resolver 3; `Cargo.lock` коммитится.
- Единственная новая runtime-зависимость — `uniffi 0.33.0` (обоснование: ADR-026 решение 4 разрешает вводить UniFFI в Фазе 4; JNA/kotlinx-coroutines — RN-сторона, добавляются в `apps/mobile`, не здесь). Прочие зависимости запрещены (правило репозитория).
- CI-джоб `rust` (fmt --check, clippy `-D warnings` --all-targets, cargo test) должен остаться зелёным; CI не ослаблять и не расширять в этом PR.
- Device-смoke **отложен решением владельца 2026-12-11** (hard prerequisite `apps/mobile` отсутствует — ADR-026 решение 6); в PR и отчёте — честно, без выдуманных результатов.
- UTF-8 без BOM; `node tools/ci/architecture-checks.mjs` должен пройти (новые .md — с валидным frontmatter).
- librqbit в этот phase НЕ подключается (Фаза 5 плана): FFI работает поверх `StubEngine`.

## Review Focus

- Параллельные FFI-вызовы из нескольких потоков TurboModule: состояние защищено `Mutex` внутри бэкенда; тесты однопоточные — гонки не покрыты тестами (риск принят, sync-first).
- `u64`-поля (sizeBytes и т.п.) > 2^53 теряют точность в JS-числе RN: ловушка документирована в R1-доке, тестом не ловится.
- Callback из Rust-потока в JVM без `AttachCurrentThread` = crash (R-1): минимальный контракт callback-ов не содержит; правило задокументировано для Фазы 5.
- Kotlin bindings не компилируются в этом PR (нет gradle-проекта до `apps/mobile`): верификация — факт генерации + ревью; компиляция — со смоуком.
- cdylib для Android: проверяется фактической cross-сборкой (артефакт + размер), без device-прогона.

---

### Task 1: FFI-типы, ошибка и конверсии в модели контракта

**Files:**
- Modify: `core/rust/crates/omp-ffi/Cargo.toml` (deps: `uniffi = "0.33.0"`, `omp-engine = { path = "../omp-engine" }`; `[lib] crate-type = ["cdylib", "lib"]`)
- Create: `core/rust/crates/omp-ffi/src/types.rs`
- Create: `core/rust/crates/omp-ffi/src/error.rs`
- Modify: `core/rust/crates/omp-ffi/src/lib.rs` (модули + doc-комментарий вместо placeholder)
- Test: `core/rust/crates/omp-ffi/tests/types_conversions.rs`

**Interfaces:**
- Consumes: `omp_engine::models::{AddTorrentRequest, AddTorrentOptions, TorrentStatus, TorrentFile, TorrentState, EngineState, EngineErrorCode, EngineStatus, Validate}`.
- Produces: `omp_ffi::types::{EngineConfig, AddTorrentOptions, AddTorrentRequest, TorrentFile, TorrentStatus, TorrentState, EngineState, EngineStatus}` (все `uniffi::Record`/`Enum`, поля snake_case → UniFFI-маппинг); `omp_ffi::error::FfiError` (`uniffi::Error`, варианты `NotFound(String)`, `InvalidInput(String)`, `IoError(String)`, `NetworkError(String)`, `EngineStopped(String)`, `Unknown(String)`; ручной `Display` + `std::error::Error`; метод `code(&self) -> omp_engine::models::EngineErrorCode`). Конверсии: `types::AddTorrentRequest::to_contract(&self) -> Result<omp_engine::models::AddTorrentRequest, FfiError>` (конверсия + `validate()`, ошибка — `InvalidInput`); `From<omp_engine::models::X> for types::X` для output-типов (`TorrentStatus`, `TorrentFile`, `TorrentState`, `EngineState`, `EngineStatus`).

- [ ] **Step 1: Написать падающие тесты** `tests/types_conversions.rs`:
  - `add_request_to_contract_valid` — валидный запрос конвертируется в модель контракта (поля совпадают);
  - `add_request_to_contract_invalid_uri` — пустой `uri` → `FfiError::InvalidInput`;
  - `add_request_to_contract_invalid_info_hash` — `infoHash` не 40-hex → `InvalidInput`;
  - `torrent_status_from_contract_roundtrip` — `From<omp_engine::models::TorrentStatus>` копирует все поля (включая `files`, enum-состояния).

- [ ] **Step 2: Убедиться, что тесты падают** — `cargo test -p omp-ffi` в `core/rust` → FAIL (модулей нет).

- [ ] **Step 3: Реализовать** `error.rs`, `types.rs`, `lib.rs`, правки `Cargo.toml` по Interfaces-блоку. Ожидание UniFFI 0.33.0 (derive `Record`/`Enum`/`Error`, `setup_scaffolding!` — в Task 3) сверить с исходником краita в registry после первого `cargo fetch`; при расхождении сигнатур — минимальная правка + ruling в ledger.

- [ ] **Step 4: Тесты зелёные** — `cargo test -p omp-ffi` → PASS; `cargo fmt --check` чисто.

- [ ] **Step 5: Commit** — `feat(rust): omp-ffi contract types, FfiError and contract-model conversions`.

### Task 2: EngineBackend trait + StubEngine

**Files:**
- Create: `core/rust/crates/omp-ffi/src/engine.rs`
- Modify: `core/rust/crates/omp-ffi/src/lib.rs` (`pub mod engine;`)
- Test: `core/rust/crates/omp-ffi/tests/stub_engine.rs`

**Interfaces:**
- Consumes: типы Task 1, `FfiError`, `to_contract`.
- Produces: `omp_ffi::engine::EngineBackend` (trait, `Send + Sync`):
  `initialize(&self, config: EngineConfig) -> Result<(), FfiError>`;
  `start(&self) -> Result<(), FfiError>`; `stop(&self) -> Result<(), FfiError>`;
  `add_torrent(&self, request: AddTorrentRequest) -> Result<String, FfiError>` (возвращает infoHash);
  `list_torrents(&self) -> Result<Vec<TorrentStatus>, FfiError>`;
  `torrent_status(&self, info_hash: &str) -> Result<TorrentStatus, FfiError>`;
  `engine_status(&self) -> EngineStatus`.
  `omp_ffi::engine::StubEngine` (`new() -> Self`, внутренняя мутабельность через `Mutex`, `Default`).

  Правила StubEngine (пин):
  - `initialize`: пустой `data_dir`/`downloads_dir` → `InvalidInput`; успех → состояние `Initializing`; повторный `initialize` сбрасывает состояние.
  - `start`: без `initialize` → `InvalidInput("engine not initialized")`; уже `Ready` → `InvalidInput("engine already started")`; иначе → `Ready`.
  - `stop`: не `Ready` → `EngineStopped("engine is not running")`; иначе → `Stopped` (конфиг сохраняется).
  - `add_torrent`/`list_torrents`/`torrent_status` не из `Ready` → `EngineStopped("engine is not running")`.
  - `add_torrent`: валидация через `to_contract` → `InvalidInput`; дубль infoHash → `InvalidInput("torrent already exists")`; hash — переданный, иначе детерминированный заглушка-формат `format!("{:040x}", counter)`; новый торрент: `state=Queued`, `progress=0.0`, rates/sizes = 0, `files=[]`.
  - `torrent_status`: неизвестный hash → `NotFound("torrent not found: <hash>")`.
  - `engine_status`: прямое отображение внутреннего состояния, `message=None`.

- [ ] **Step 1: Падающие тесты** `tests/stub_engine.rs`: полный жизненный цикл (init→start→ready); `start` до init → `InvalidInput`; `add` до start → `EngineStopped`; валидный add возвращает hash и появляется в `list_torrents`; дубль → `InvalidInput`; неизвестный hash → `NotFound`; `stop`→`Stopped`, повторный `stop` → `EngineStopped`; пустой config → `InvalidInput`.

- [ ] **Step 2: Прогон — FAIL** (`cargo test -p omp-ffi`).

- [ ] **Step 3: Реализовать** `engine.rs` по правилам выше.

- [ ] **Step 4: PASS** — `cargo test -p omp-ffi`; `cargo fmt --check`.

- [ ] **Step 5: Commit** — `feat(rust): EngineBackend trait and in-memory StubEngine for FFI contour`.

### Task 3: UniFFI-поверхность — объект RustEngine

**Files:**
- Modify: `core/rust/crates/omp-ffi/src/lib.rs` (`uniffi::setup_scaffolding!();`)
- Create: `core/rust/crates/omp-ffi/src/api.rs`
- Test: `core/rust/crates/omp-ffi/tests/ffi_api.rs`

**Interfaces:**
- Consumes: Task 1–2.
- Produces: `omp_ffi::api::RustEngine` — `#[derive(uniffi::Object)]`, поле `backend: Box<dyn EngineBackend>`;
  `#[uniffi::constructor] new() -> Arc<Self>` (ставит `StubEngine`);
  `#[uniffi::export] impl` методы (sync): `initialize(&self, config: EngineConfig) -> Result<(), FfiError>`; `start(&self)`; `stop(&self)`; `add_torrent(&self, request: AddTorrentRequest) -> Result<String, FfiError>`; `list_torrents(&self) -> Result<Vec<TorrentStatus>, FfiError>`; `get_torrent_status(&self, info_hash: String) -> Result<TorrentStatus, FfiError>`; `get_engine_status(&self) -> EngineStatus`.
  Все методы делегируют бэкенду 1:1 (без дополнительной логики).

- [ ] **Step 1: Падающие тесты** `tests/ffi_api.rs`: через `RustEngine::new()` — lifecycle (init/start/status Ready/stop), `get_torrent_status` unknown → ошибка `NotFound`, `add_torrent` invalid → `InvalidInput`, `list_torrents` до start → `EngineStopped`. (Вызовы через scaffolding на Rust-стороне; foreign-путь проверяется Task 5.)

- [ ] **Step 2: FAIL** (`cargo test -p omp-ffi`).

- [ ] **Step 3: Реализовать** `api.rs` + `setup_scaffolding!` в `lib.rs`. Точный синтаксис 0.33.0 (`#[uniffi::Object]`, `#[uniffi::constructor]`, `#[uniffi::export]`) — по странице книги proc_macro/interfaces и исходнику; при расхождении — ruling в ledger.

- [ ] **Step 4: PASS** — `cargo test -p omp-ffi`; `cargo clippy --all-targets -- -D warnings` (workspace) чисто; `cargo fmt --check`.

- [ ] **Step 5: Commit** — `feat(rust): UniFFI RustEngine object (sync-first FFI contract, ADR-026)`.

### Task 4: Android cross-сборка cdylib

**Files:**
- Create: `core/rust/build-android-ffi.ps1` (по образцу `core/rust/spikes/rqbit-android/build-android.ps1`: NDK 28.2.13676358, linker/env для `aarch64-linux-android`)

**Interfaces:**
- Consumes: workspace `omp-ffi` (Tasks 1–3).
- Produces: артефакт `core/rust/target/aarch64-linux-android/release/libomp_ffi.so`; скрипт — воспроизводимая команда сборки (документируется в R1-доке).

- [ ] **Step 1: Написать скрипт** (env: `CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER`, CC/CXX/CARGO_ENCODED flags по spike-скрипту; команда `cargo build -p omp-ffi --target aarch64-linux-android --release`).

- [ ] **Step 2: Запустить** — Expected: `Finished release`, `.so` существует; зафиксировать размер (факт, не оценка).

- [ ] **Step 3: Commit** — `build(rust): android cross-build script for omp-ffi cdylib`.

### Task 5: Генерация Kotlin bindings

**Files:**
- Create: `core/rust/bindings/kotlin/**` (сгенерированные файлы, коммитятся — конвенция репозитория: generated-артефакты в git, см. `contracts/torrent-engine/dist`)
- Create: `core/rust/bindings/README.md` (как перегенерировать: версия uniffi-bindgen, команда, путь к cdylib)

**Interfaces:**
- Consumes: `libomp_ffi.so`/host-cdylib (Task 3–4), `uniffi-bindgen` 0.33.0.
- Produces: скоммиченные Kotlin bindings; задокументированная команда регенерации.

- [ ] **Step 1: Установить/найти uniffi-bindgen 0.33.0** — проверить точный механизм (`cargo install --locked uniffi_bindgen --version 0.33.0` либо bin из `uniffi`-краita; сверить с книгой «Generating bindings»/репозиторием uniffi-rs). Занести в ledger фактический механизм и версию.

- [ ] **Step 2: Сгенерировать Kotlin** из собранной библиотеки (`uniffi-bindgen generate <lib> --language kotlin --out-dir core/rust/bindings/kotlin`). Expected: файлы bindings создаются без ошибок.

- [ ] **Step 3: Написать `bindings/README.md`** — версия инструмента, точная команда регенерации, требование JNA ≥ 5.12.0 (ADR-026 решение 4), статус «компиляция верифицируется в apps/mobile (Фаза 4 smoke)».

- [ ] **Step 4: Commit** — `feat(rust): generated UniFFI Kotlin bindings (0.33.0) + regeneration docs`.

### Task 6: Hand-written TurboModule-обёртка (staging)

**Files:**
- Create: `core/rust/bindings/turbomodule/OmpTorrentEngineModule.kt` (staging-источник)
- Create: `core/rust/bindings/turbomodule/README.md` (статус staging, зависимости JNA ≥ 5.12.0 / kotlinx-coroutines ≥ 1.6.4, путь переноса в `apps/mobile` при появлении скелета — ADR-026 решение 6)

**Interfaces:**
- Consumes: generated bindings (Task 5), контракт Task 3.
- Produces: Kotlin-класс обёртки: загрузка native-библиотеки, инициализация `RustEngine`, методы, зеркалящие FFI-контракт (`initialize/start/stop/addTorrent/listTorrents/getTorrentStatus/getEngineStatus`), JNI-ловушки прокомментированы в коде (`AttachCurrentThread` на каждом пути callback из Rust-потока — паттерн из книги uniffi «Advise on Rust → Java interop»: `JavaVM` в `OnceCell`, `attach_current_thread_permanently` в `on_thread_start` потоков рантайма).

- [ ] **Step 1: Написать обёртку** по Interfaces. Явно НЕ компилируется в этом PR (нет gradle/RN-проекта) — шапка файла и README фиксируют это честно.

- [ ] **Step 2: Ревью-чек** — обёртка не добавляет логики сверх делегирования bindings; все JNI-ловушки из R1-доки (Task 7) отражены в комментариях.

- [ ] **Step 3: Commit** — `feat(rust): hand-written TurboModule wrapper (staging, pre-apps/mobile)`.

### Task 7: Документация и финальная верификация

**Files:**
- Create: `docs/knowledge/12-Development/UniFFI TurboModule Contour.md` (R1-дока: «UniFFI ≠ TurboModules + ловушки»)
- Modify: `docs/knowledge/03-Core/Rust Core.md` (разделы Scope/Dependencies/Testing/Acceptance — факт после Фазы 4 ч.1)
- Modify: `docs/superpowers/plans/2026-12-11-rust-engine-plan.md` (чекбоксы Фазы 4: выполнено/отложено с датами и ссылкой на этот план)

**Interfaces:**
- Consumes: всё вышеперечисленное.
- Produces: R1-дока (обязательный критерий выхода Фазы 4 по ADR-026 решение 3); обновлённые docs.

Содержание R1-доки (обязательно): generated UniFFI bindings ≠ TurboModules (R-1) и почему hand-written обёртка обязательна; sync-first rationale (R-2); JNI-правило `AttachCurrentThread` (паттерн JavaVM/OnceCell, когда появятся callback/events в Фазе 5); JNA ≥ 5.12.0 / kotlinx-coroutines ≥ 1.6.4; ловушка u64 > 2^53 в RN JS; MPL-2.0 source-offer (ADR-025 решение 5); статус device-смoke (отложен, prerequisite `apps/mobile`); команда регенерации bindings; команда android-сборки.

- [ ] **Step 1: Написать R1-доку** (frontmatter по конвенции 12-Development, как в `Rqbit Android Spike Device Checks.md`).

- [ ] **Step 2: Обновить `Rust Core.md`** — факты, не обещания (тесты, версии, артефакты).

- [ ] **Step 3: Обновить трек-план** — чекбоксы Фазы 4 с честным статусом (часть 1 выполнена; smoke отложен решением владельца 2026-12-11).

- [ ] **Step 4: Полная верификация** — в `core/rust`: `cargo fmt --check`; `cargo clippy --all-targets -- -D warnings`; `cargo test` (весь workspace — существующие тесты omp-engine не должны сломаться); из корня: `node tools/ci/architecture-checks.mjs`. Все фактические результаты — в ledger и отчёт.

- [ ] **Step 5: Commit** — `docs(rust): R1 UniFFI/TurboModule contour doc, module doc update, phase 4 status`.

---

## Out of scope (явно)

- librqbit-адаптер за `EngineBackend` — Фаза 5 плана.
- События `EngineEvent` / async / callbacks — при появлении потребителя (R-2, ADR-026).
- Компиляция Kotlin/gradle-инфраструктура и device-смoke — после `apps/mobile` (RN Phase 2 skeleton).
- CI-изменения (NDK-джоб и т.п.) — отдельное решение владельца.
- iOS staticlib — Фаза 6 (ADR-026 решение 5).