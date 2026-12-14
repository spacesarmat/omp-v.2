---
type: module
id: LIBRQBIT-ADAPTER
status: active
version: 0.1.0
owner:
platforms: [android, ios]
tags: [module, core, rust, torrent-engine, librqbit]
---

# Librqbit Adapter (`core/rust/crates/omp-engine/src/librqbit/` + `omp-ffi`)

## Purpose

Вторая реализация контракта `TorrentEngine` (`contracts/torrent-engine`,
PR #22) — адаптер librqbit 9.1.0, резервная ветка D-B гибридного аудита
(`docs/architecture/hybrid-torrent-engine-audit.md`, approved 2026-12-11;
ADR-024). Фаза 5 мастер-плана (`docs/superpowers/plans/2026-12-12-rust-local-adapter-plan.md`;
дизайн `docs/superpowers/specs/2026-12-11-rust-local-adapter-design.md`,
approved владельцем 2026-12-12). Sync-first: все librqbit-futures драйвятся
через `block_on` на собственном tokio-runtime адаптера — FFI-поверхность
остаётся синхронной (ADR-025 решение 6 / ADR-026 решение 2).

## Scope

- `core/rust/crates/omp-engine/src/librqbit/`:
  - `engine.rs` — `LibrqbitEngine`: lifecycle (new/initialize/start/stop,
    `engine_status`) + torrent-операции (add/list/status) с ready-guard
    `require_ready`;
  - `state_map.rs` — `map_state` (фиксированная таблица состояний) и
    `to_torrent_status` (сборка + контрактный `Validate`);
  - `registry.rs` — `HashRegistry`: info hash (lowercase hex) → id librqbit;
  - `error.rs` — `EngineFailure`: контрактный `EngineErrorCode` + message
    (внутренний тип адаптера; маппинг в `FfiError` — на стороне omp-ffi);
  - `events.rs` — `derive_events`: чистая деривация контрактных
    `EngineEvent` из двух последовательных снапшотов (ручной mirror TS-моста
    событий).
- `core/rust/crates/omp-ffi/src/librqbit_backend.rs` — `LibrqbitBackend`:
  обёртка `EngineBackend` над `LibrqbitEngine`; `RustEngine::new()`
  (`api.rs`) выбирает backend по cargo-фиче `librqbit` (по умолчанию OFF —
  `StubEngine`).
- `core/rust/crates/omp-ffi/tests/librqbit_engine.rs` — parity-тесты
  (gated фичей `librqbit-offline`).

## Фичи cargo

- `omp-engine`: `librqbit` = `["dep:librqbit", "dep:tokio"]` (librqbit
  `=9.1.0`, `default-features = false`, `features = ["rust-tls"]` — pin,
  верифицированный на устройстве в spike Фазы 3, PR #24); `offline-tests` —
  offline-профиль сессии (без DHT/trackers/LSD/listener), test-only;
- `omp-ffi`: `librqbit` = passthrough в `omp-engine/librqbit`;
  `librqbit-offline` = `["librqbit", "omp-engine/offline-tests"]` — test-only
  конфигурация (ruling владельца R20), не production;
- по умолчанию OFF: CI-джоба `rust` и feature-off сборки (Android `.so` без
  флага) librqbit не тянут (митигция R-4); feature-on включается флагом
  (сборка `.so` — задача 14).

## Non-Goals

- логика выбора/fallback движков: принадлежит TS-слою `EngineManager`
  (ADR-027, вариант (b)); Rust получает чистый адаптер;
- HTTP API (D5): in-process фасад `Api`, без loopback-поверхности;
- новые FFI-методы: доставка событий — TS-деривация через polling
  (D2, вариант A); `drain_events()` отложен до появления реального
  потребителя точных переходов.

## Public Contracts

- serde-зеркало контракта `TorrentEngine` (`TorrentStatus`, `EngineStatus`,
  `EngineEvent`, `EngineErrorCode`) — `crates/omp-engine/src/models.rs`;
- FFI-поверхность не изменилась (правило ADR-026): `RustEngine` —
  initialize/start/stop/add_torrent/list_torrents/get_torrent_status/
  get_engine_status; backend выбирается на этапе сборки;
- parity с `StubEngine` через trait `EngineBackend` (`crates/omp-ffi`).

## Lifecycle (правила `engine.rs`, запинены тестами)

- `new`: без сессии; state `Stopped`;
- `initialize`: пустые `data_dir`/`downloads_dir` → `InvalidInput`; config
  сохраняется; state `Initializing`; сессия НЕ создаётся — отклонение D-1
  (ниже);
- `start`: не инициализирован / уже `Ready` → `InvalidInput`; иначе создаётся
  сессия (`Session::new_with_opts` + in-process `Api`, D5); state `Ready`;
  ошибка создания сессии → state `Error` + `IoError` с сообщением;
- `stop`: не `Ready` → `EngineStopped`; `session.stop()`; handles дропаются;
  state `Stopped`; config сохраняется; рестарт после `stop` пересоздаёт
  сессию (fastresume восстанавливает состояние — сессия не resumable после
  `stop()`);
- torrent-операции вне `Ready` → `EngineStopped` (ready-guard);
- `add_torrent`: add-future ограничен `METADATA_TIMEOUT` = 180 s (дизайн,
  вариант (a); значение зафиксировано 2026-12-13 по device-замеру задачи 15 —
  вариативность DHT-латентности, cold-спайк ~2 мин): по истечении future
  дропается, вызывающий получает `unknown`;
- `engine_status`: state + message (в `Error` — сообщение последней ошибки);
  не паникует никогда.

## Карта состояний (фиксированная таблица, `state_map.rs`)

Порядок приоритетов значителен — первая совпавшая строка побеждает:

| # | Условие (librqbit `TorrentStats`)                | Контракт `TorrentState` |
|---|--------------------------------------------------|-------------------------|
| 1 | `error.is_some()` или state `Error`              | `error`                 |
| 2 | `Paused` или `Initializing { paused: true }`     | `paused`                |
| 3 | `finished`                                       | `seeding`               |
| 4 | `Initializing { paused: false }`, `total_bytes > 0`  | `checking`          |
| 5 | `Initializing { paused: false }`, `total_bytes == 0` | `metadata`          |
| 6 | `Live`                                           | `downloading`           |

`queued` и `removed` недостижимы из stats librqbit 9.1.0: новый torrent до
metadata — это `metadata`, удалённый torrent просто отсутствует в списке.

`to_torrent_status`: `infoHash` — lowercase (ruling R4a); `name` —
`details.name`, иначе basename `output_folder`, иначе info hash; `progress` —
`progress_bytes / total_bytes`, кламп `0..=1`; rates — из `stats.live`;
`files` — маппинг `file_progress` (0 при `length == 0`); провал валидации —
внутреннее нарушение инварианта → `invalid_input`.

## Отклонения (от дизайна / особенности librqbit)

- **D-1**: дизайн (строка 108) размещал `Session` в `initialize`, но
  librqbit 9.1.0 не имеет `Session::start()`, и сетевая активность до
  `start()` недопустима → сессия создаётся в `start()`. Отклонение
  approved в ревью;
- **D-2/D-3**: опции контракта `options` (`seedRatio`/`sequential`/
  `initialSeeding`) и `name` не имеют per-torrent аналога в librqbit
  9.1.0 — `AddTorrentOptions` не несёт этих полей; имя torrent берётся из
  метаданных (`add_torrent`, engine.rs :385-389). Контрактные поля
  сохраняются: маппинг задокументирован в коде; из контракта маппится
  только `output_folder` (save_path) (engine.rs :414); семантика
  `sequential` — stream-aware prioritization (дизайн :121-123, :326).
- offline-добавление «голого» магнита невозможно: librqbit
  (session.rs:1267-1270) до регистрации возвращает «no known way to resolve
  peers» для torrent без metadata/DHT/trackers/initial_peers — запинено
  тестом `add_magnet_offline_reports_peer_resolution_error` (отклонение
  approved в ревью);
- проверочные лимиты (дизайн, строки 124-126; spike-ориентир S21: CPU
  ~90-98% одного ядра, RAM ~38 MB): `CONCURRENT_INIT_LIMIT` = 2,
  `RUNTIME_WORKER_THREADS` = 2, `PEER_LIMIT_PER_TORRENT` = 50 — все НИЖЕ
  defaults librqbit 9.1.0 (3 / 8 / 128); финальные значения фиксируются
  замером на устройстве (задача 15).

## Dependencies

- `librqbit` `=9.1.0` (Apache-2.0) — `default-features = false`,
  `features = ["rust-tls"]` (rustls, без openssl);
- `tokio` 1 (`rt-multi-thread`, `time`) — собственный runtime адаптера
  (spike-паттерн);
- внутренние: модели `omp-engine` (`Validate`, типы контракта); `omp-ffi` —
  `EngineBackend`, `FfiError`.

## Events

- `derive_events` (Rust): added (новый hash) / progress (рост без
  завершения) / completed (выводится из финального состояния progress ≥ 1.0,
  а не из перехода); removal-событий в контракте нет; порядок: все added,
  затем progress/completed в порядке curr;
- ручной mirror TS-моста событий (`core/engine-manager/src/event-bridge.ts`,
  `createEventBridge`/`deriveEvents`): перекрёстные комментарии в обоих
  файлах; любое изменение правил применяется в обеих реализациях;
- `EngineStopped` не деривируется в `derive_events` — TS-мост эмитит его на
  переходе ready→stopped (один раз на переход).

## Permissions / Capabilities

- собственных нет: сетевые операции адаптер выполняет только через librqbit
  (DHT/trackers/LSD) и файловую систему (`data_dir`, `downloads_dir`);
  разрешения платформы (Android) выдаются на уровне приложения;
- `EngineCapabilities` — контрактное поле; предоставляет его composition
  root платформы (задача 14), а не адаптер.

## Platform Support

- Android — цель Фазы 5: `libomp_ffi.so` с librqbit-фичей
  (`build-android-ffi.ps1`), device smoke S21 (задача 15, два этапа);
- iOS — FFI-контур существует (ADR-026); librqbit-адаптер на устройстве не
  верифицирован;
- хост (Windows/Linux) — cargo-сборки и тесты; CI-джоба `rust-librqbit`.

## Data and Migrations

- `data_dir` — состояние сессии (persistence JSON + DHT config);
  `downloads_dir` — output folder сессии;
- fastresume: после рестарта librqbit восстанавливает персистентное
  состояние; registry перестраивается из `api_torrent_list` на каждой
  list/status-операции (id могут меняться между сессиями — info hash
  стабилен; записи без id пропускаются, ruling R9);
- собственных миграций нет: Фаза 5 не вводит схему хранения.

## Security

(дизайн §4; критерий выхода задачи 13)

- нет HTTP API (D5): in-process фасад `Api` — нет loopback/auth-поверхности;
- секретов в Фазе 5 нет (ни ключей, ни токенов в адаптере и пакете);
- лимиты соединений — константы (`CONCURRENT_INIT_LIMIT`,
  `RUNTIME_WORKER_THREADS`, `PEER_LIMIT_PER_TORRENT`, `METADATA_TIMEOUT`);
  финальные значения фиксирует задача 15 (замер на устройстве);
- u64 → JS: потеря точности при > 2^53 — TurboModule spec использует
  `string` для u64-полей (задача 14, дизайн, строка 234);
- ENC-3B: platform-verifier init до первого HTTPS-трекера — требование
  этапа 2 device smoke (задача 15);
- TLS: rustls (`rust-tls`), без openssl.

## Testing

- юнит-тесты `omp-engine` (state_map: все шесть строк таблицы; registry:
  R4a/R9; error: helpers; events: правила 1-5; engine: lifecycle +
  torrent-операции + offline-профиль);
- parity-тесты `omp-ffi/tests/librqbit_engine.rs` (12 тестов, gated
  `librqbit-offline`): lifecycle, add file/magnet, duplicate, unknown hash,
  stop, reinitialize;
- CI: джоба `rust-librqbit` — clippy + test с фичей `librqbit` и offline-шаг
  (`librqbit-offline`); джоба `rust` (feature off) не меняется — CI не
  ослаблен.

## Compatibility and Versioning

- librqbit запинен `=9.1.0` (device-verified pin spike Фазы 3); обновление —
  только через новый spike и ADR;
- контракты — единственный источник типов; дрейф ловят кросс-языковые
  fixture-тесты Фазы 1;
- джоба `rust` (feature off) не изменилась — feature-off сборки (включая
  текущий Android `.so` StubEngine) не затронуты.

## Acceptance Criteria

- [x] parity с `StubEngine` через `EngineBackend` (задача 8);
- [x] lifecycle-правила запинены тестами (задачи 5-6);
- [x] фиксированная таблица состояний + `to_torrent_status` с `Validate`
  (задача 2);
- [x] CI-джоба `rust-librqbit` (задача 13);
- [x] device smoke S21, два этапа (задача 15) — 2026-12-13, S21 Ultra (SM-G998B, Android 15), stage 1+2 выполнены; детали — [[12-Development/UniFFI TurboModule Contour|UniFFI TurboModule Contour]];
- [x] финальные константы лимитов зафиксированы замером (задача 15) — METADATA_TIMEOUT 10→180 s по device-замеру (owner batch 2, 594224c); остальные константы (2/2/50) — лимиты ниже дефолтов librqbit 9.1.0, подтверждены замером без изменений.

## Related ADRs

- ADR-025 Rust Core Stack (approved) — решение 1: `omp-engine` = типы
  контракта + librqbit-адаптер; решение 6: sync-first;
- ADR-026 Mobile FFI Contour (approved) — UniFFI/TurboModules; FFI-поверхность
  не меняется при смене backend;
- ADR-024 Mobile Engine Strategy (proposed) — rust-local как резерв D-B;
- ADR-027 Engine Manager Placement (approved) — вариант (b): manager в TS,
  Rust — чистый адаптер;
- ADR-011 D2 — schema-first контракты.

## Related Documents

- `docs/superpowers/specs/2026-12-11-rust-local-adapter-design.md` — дизайн
  (approved 2026-12-12): D1-D7, §3, §4 (security);
- `docs/superpowers/plans/2026-12-12-rust-local-adapter-plan.md` — задачи 1-15;
- [[03-Core/Rust Core|Rust Core]] — workspace и FFI-поверхность;
- [[03-Core/Engine Manager|Engine Manager]] — TS-слой выбора/fallback и
  событийный мост (mirror `derive_events`);
- `docs/architecture/hybrid-torrent-engine-audit.md` — направление D-B;
- `core/rust/spikes/rqbit-android/` — spike Фазы 3 (PR #24, verdict GO).

## Open Questions

- финальные значения констант лимитов — задача 15 (замер на устройстве);
- ENC-3B: verifier-init либо явный DHT-only прогон — этап 2 задачи 15
  (зафиксировать в отчёте);
- iOS-верификация librqbit-адаптера — в Фазу 5 не входит.