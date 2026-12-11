---
type: module
id: RUST-CORE
status: active
version: 0.1.0
owner:
platforms: [android, ios]
tags: [module, core, rust, torrent-engine]
---

# Rust Core (`core/rust/`)

## Purpose

Фундаментальный torrent-движок OMP: serde-зеркало контракта `TorrentEngine`
(`contracts/torrent-engine`, PR #22) и будущее FFI-приложение для RN-клиента
(ADR-025, ADR-026). Фаза 2 плана R0 (`docs/superpowers/plans/2026-12-11-rust-engine-plan.md`)
создаёт toolchain-каркас и кросс-языковые contract-тесты; сам torrent-функционал
появится в Фазе 3 (spike librqbit, гейт ветки) и Фазе 4 (UniFFI bindings).

## Scope

- `core/rust/` — cargo workspace (resolver 3):
  - `crates/omp-engine` — модели контракта (serde-зеркало схемы) + ручные
    паттерн-проверки (`infoHash` 40-hex, `EngineId`), кросс-языковые
    contract-тесты на общем fixture-наборе `contracts/torrent-engine/fixtures/`;
  - `crates/omp-ffi` — placeholder FFI-контура (UniFFI добавляется в Фазе 4
    согласно ADR-026 решение 4, с обоснованием в PR).
- `core/rust/rust-toolchain.toml` — pin toolchain 1.100.1 (components:
  rustfmt, clippy).
- CI-джоб `rust` в `.github/workflows/ci.yml`: fmt --check, clippy
  `-D warnings`, cargo test; кэш `core/rust/target` через GitHub-owned
  `actions/cache` (action policy репозитория: только GitHub-owned /
  owner-owned / allowlisted actions — сторонние toolchain-акшены запрещены,
  rustup на runner-ах уже есть, pin ставится автоматически из
  `rust-toolchain.toml`).

## Non-Goals

- Реализация torrent-движка (librqbit и т.п.) — не в Фазе 2; зависимости
  torrent-стека без отдельного решения не добавляются.
- UniFFI bindings и TurboModule-обёртки — Фаза 4 (ADR-026).
- Генерация кода из схемы: зрелого мейнтейнящегося генератора
  JSON Schema → Rust-структуры в экосистеме нет; модели пишутся руками как
  зеркало схемы, а дрейф ловят fixture-тесты (см. Testing). Отклонение от
  формулировки плана «генерация serde-структур из схемы» зафиксировано здесь
  и в PR; альтернативы (ts-rs и подобные) не приняты решением владельца.

## Public Contracts

- Единственный публичный контракт модуля — `contracts/torrent-engine`
  (schema-first, ADR-011 D2). Rust-модели в `omp_engine::models` — зеркало:
  camelCase JSON (`rename_all = "camelCase"`), `deny_unknown_fields` при
  `additionalProperties: false`, enums для строковых enum-ов схемы.
- Required+nullable поля (`EngineStatus.message`, `EngineHealth.message`)
  реализованы через `required_nullable_string` (deserialize_any + visitor):
  отсутствующее поле — ошибка serde, явный `null` — `None`. Plain `Option<T>`
  не годится: serde не различает missing и null (оба дают `None`), что
  расходилось бы с TS/ajv-стороной.

## Dependencies

- `serde` (MIT/Apache-2.0, derive) — runtime-зависимость `omp-engine`.
- `serde_json` (MIT/Apache-2.0) — dev-зависимость (contract-тесты).
- Лицензионная позиция (ADR-025 решение 5): только MIT/Apache-2.0, copyleft
  (GPL/LGPL) исключён; новые зависимости — только с обоснованием в PR.
- MSRV workspace: 1.100.1 (ADR-025 решение 2 / план Q-3); edition 2024.

## Events

Не определяет и не потребляет события (Event Bus не затронут). События
контракта (`EngineEvent`) описаны в модели и проверяются fixtures.

## Permissions / Capabilities

Не применимо на Фазе 2 (чистые модели без side effects). Capabilities-модель
движков (`EngineCapabilities`) — часть контракта Engine Manager (TOR-005).

## Platform Support

- Сборка и тесты: любая платформа с Rust 1.100.1 (локально проверено:
  Windows x86_64; CI: ubuntu-latest).
- Mobile-кросс-сборка (`aarch64-linux-android`, rustls без OpenSSL) — Фаза 3
  (spike на S21, `R5CR102C5AA`).

## Data and Migrations

Не применимо: модуль не хранит состояние. Контракт версионируется в
`contracts/torrent-engine` (schema-first); изменение схемы требует
одновременного обновления схемы, TS-codegen, fixtures и Rust-моделей —
fixture-тесты падают при расхождении.

## Security

Зависимости минимальны и лицензионно чисты. Паттерны безопасности
(`infoHash`, `EngineId`, границы progress 0..=1, deny_unknown_fields)
зеркалируют схему и проверяются тестами.

## Testing

- `cargo test` (workspace):
  - `contract_fixtures.rs` — общий fixture-набор с TS/ajv-стороной
    (`contracts/torrent-engine/src/validate.test.ts`): valid-фикстуры
    парсятся и валидируются своей моделью, invalid-фикстуры отклоняются
    ВСЕМИ парсерами;
  - `model_rules.rs` — граничные правила схемы (паттерны, границы progress,
    unknown fields, required-vs-null message, camelCase-сериализация).
- Итого 11 тестов (2 + 9), локально: clippy `-D warnings` и `cargo fmt`
  чистые. Критерий выхода Фазы 2 «кросс-языковые contract-тесты зелёные
  в CI (ajv + cargo test на общем fixture-наборе)» — ajv-сторона уже зелёная
  в CI (PR #22), cargo-сторона проверяется джобом `rust`.

## Compatibility and Versioning

- Workspace version 0.1.0; toolchain pin 1.100.1 (stable, 2026-11-25);
  edition 2024; resolver 3.
- `Cargo.lock` коммитится (воспроизводимость CI-сборки).

## Acceptance Criteria

- [x] `rust-toolchain.toml` pin 1.100.1; workspace с крейтами `omp-engine`,
  `omp-ffi`.
- [x] Serde-модели Фазы 1 (зеркало схемы, включая Engine Manager/TOR-005).
- [x] `cargo test` прогоняет общие fixtures Фазы 1.
- [x] CI-джоб `rust` (fmt/clippy/test + кэш `target/`).
- [x] Время джобы зафиксировано в отчёте (R-4): первый прогон CI на PR #23
  (commit `e4a9a54`, ubuntu-latest, 2026-12-11) — джоб `rust` completed
  success за **23 сек** (07:17:32 → 07:17:55 UTC; job 149813516208).
- [x] Документ-итог R0 сверен с P-1: toolchain (pin 1.100.1), edition 2024,
  MSRV 1.100.1, workspace layout `core/rust/crates/*`, CI-джоб `rust`,
  лицензионная позиция (serde MIT/Apache-2.0; UniFFI MPL-2.0 — Фаза 4,
  ADR-026) — решения приняты в ADR-025/026 (approved), этот документ —
  фактическое состояние.

## Related ADRs

- ADR-025 Rust Core Stack (approved) — stack, toolchain pin, лицензия.
- ADR-026 Mobile FFI Contour (approved) — UniFFI/TurboModules (Фаза 4).
- ADR-011 D2 — schema-first контракты.

## Open Questions

- ~~Фаза 3 требует решения владельца: приоритет companion vs rust-local~~ —
  решено 2026-12-11 (владелец, вариант 2): rust-local приоритетен как технический
  трек; companion (D-A) остаётся продуктовым направлением до legal opinion.