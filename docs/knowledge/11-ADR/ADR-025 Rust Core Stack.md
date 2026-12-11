---
type: adr
id: ADR-025
status: approved
date: 2026-12-11
decision_owner: spacesarmat (repository owner)
tags: [adr, rust, core, toolchain, ci, ffi, license]
---

# ADR-025: Rust Core Stack — toolchain, cargo workspace, CI-джоб, лицензии

## Status

Approved 2026-12-11 (владелец, чат: «Приступаем» — утверждение ADR-025/ADR-026 по
defaults, принятым ранее в тот же день). Черновик подготовлен 2026-12-11 по решениям
владельца (чат, 2026-12-11: defaults Q-2/Q-3/UDL приняты). Основание:
`docs/architecture/rust-core-migration-audit.md` (proposed) §6.2 и §10.3 (проект P-1);
`docs/architecture/hybrid-torrent-engine-audit.md` (approved) §5.2 и §7.4.
Запись в Decision Log добавлена 2026-12-11 после утверждения.

## Context

- Rust-кода в репозитории ноль (0 файлов `Cargo.toml`/`*.rs`/`rust-toolchain`);
  CI (`.github/workflows/ci.yml`, 2 job) Rust-джобы не имеет (Rust-аудит §1).
- Резервный движок D-B — librqbit 9.1.0 (crates.io, 2026-10-29), **Apache-2.0**,
  edition 2024 → Rust toolchain ≥ ~1.85; репозиторий `ikatson/rqbit` (ссылка
  `idanovich/librqbit` из ТЗ — 404). Мобильная зрелость НЕ подтверждена — spike-гейт
  Фазы 3 плана `2026-12-11-rust-engine-plan.md` (гибрид-аудит §5.2).
- FFI-контур — UniFFI 0.33.0 (MPL-2.0); generated bindings НЕ TurboModules (R-1),
  FFI sync-first (R-2). Детали — ADR-026.
- `core` уже входит в `ALLOWED_TOP_DIRS` (`tools/ci/architecture-checks.mjs`) —
  размещение `core/rust/` не требует правки allowlist.
- Решения владельца 2026-12-11 (приняты defaults, чат): Q-2 = `core/rust/`;
  Q-3 = pin stable 1.100.1; UDL = proc-macros.

## Decision

1. **Размещение (Q-2).** Cargo workspace в `core/rust/` (внутри существующего `core/`,
   уже в `ALLOWED_TOP_DIRS`). Top-level `packages/bindings/` НЕ вводится (требовала бы
   правки ALLOWED_TOP_DIRS + отдельного ADR). Крейты workspace:
   - `core/rust/crates/omp-engine` — типы контракта `TorrentEngine` + адаптер librqbit;
   - `core/rust/crates/omp-ffi` — UniFFI-крейт (staticlib/cdylib для Android/iOS),
     FFI-контур по ADR-026.
2. **Toolchain (Q-3).** `rust-toolchain.toml` с pin stable **1.100.1** (установлен на
   машине разработки 2026-12-11; удовлетворяет требованию librqbit edition 2024, ≥ 1.85).
   MSRV workspace = 1.100.1 (понижение — отдельным решением); edition 2024.
3. **FFI-стиль (UDL).** UniFFI **proc-macros** (не UDL): типы генерируются прямо из
   Rust-кода, нет рассинхронизации IDL. Версия UniFFI 0.33.0 пинится в Cargo.toml
   workspace; обновление — отдельным решением.
4. **CI.** Отдельный job `rust` в существующем `ci.yml` (не трогая остальные job):
   `cargo fmt --check`, `cargo clippy -- -D warnings` (исключения — только crate-level
   `#[allow]` с комментарием-обоснованием), `cargo test` + кросс-языковые contract-тесты
   Фазы 1 плана (serde-часть); кэш `target/` (SKIP_DIRS architecture-проверок уже
   учитывает). Job блокирующий для main; «спорные линты» исключаются через `#[allow]`,
   а не ослаблением job (правило: не ослаблять CI-гейты).
5. **Лицензии.** librqbit Apache-2.0; UniFFI MPL-2.0; tokio MIT; serde/serde_json
   MIT/Apache-2.0. Позиция: зависимости MIT/Apache-2.0 не несут копилефт-обязательств
   для кода OMP. **MPL-2.0 (UniFFI) — file-level copyleft:** при дистрибуции
   исполняемого кода, скомпилированного из MPL-покрытых исходников UniFFI, покрываемые
   файлы обязаны быть доступны в виде исходников, а получатели — информированы о
   способе их получения (source offer / ссылка в документации); НЕпокрытые (проприетарные)
   файлы OMP под это обязательство не подпадают и раскрывать не требуется. Разграничение
   зафиксировано для юридического ревью (финальное заключение — юридический трек);
   GPL-трек TorrServer (ADR-015 D3 / ADR-024) на этот ADR не влияет: Apache-2.0
   GPL-обязательств не влечёт.
6. **Async.** Sync-first FFI-контракт; Tokio — opt-in per-function только при появлении
   реального потребителя (Rust-аудит R-2). Решение зафиксировано здесь и в ADR-026.

## Consequences

**Положительно:**
- `core/rust/` не ломает architecture-checks (allowlist уже покрывает `core`);
- pin toolchain снимает дрейф версий между dev-машиной и CI (R-4);
- proc-macros исключают класс ошибок «IDL ↔ код разъехались»;
- лицензионная позиция зафиксирована до первого `cargo add`.

**Отрицательно / риски:**
- Rust-джоб удлиняет CI (митигция: кэш `target/`, отдельный job);
- librqbit mobile не проверен → вся ветка гейтится spike-фазой 3 (провал = остановка
  ветки, отчёт владельцу);
- MSRV 1.100.1 консервативен (можно понизить позже отдельным решением).

## Открытые вопросы

- iOS-раннер для сборки/верификации staticlib (Mac CI vs локально у владельца) —
  Фаза 6 плана; на ubuntu-раннере iOS-сборка недоступна (R-6).
- Пин версии librqbit: 9.1.0 на момент spike; обновление — отдельным решением
  после повторной проверки license/зрелости.

## Связанные документы

- `docs/superpowers/plans/2026-12-11-rust-engine-plan.md` — план трека (фазы 0–6).
- `docs/architecture/rust-core-migration-audit.md` (proposed) — P-1, R-1..R-9.
- `docs/architecture/hybrid-torrent-engine-audit.md` (approved) — D-B, §5.2.
- ADR-024 (mobile engine strategy), ADR-026 (Mobile FFI-контур), ADR-011 D2 (Schema-first),
  ADR-015 D3, ADR-022 (mobile stack).