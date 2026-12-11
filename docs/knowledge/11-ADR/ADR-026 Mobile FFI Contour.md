---
type: adr
id: ADR-026
status: approved
date: 2026-12-11
decision_owner: spacesarmat (repository owner)
tags: [adr, ffi, uniffi, turbomodule, android, ios, mobile]
---

# ADR-026: Mobile FFI-контур — UniFFI bindings + hand-written TurboModule-обёртка

## Status

Approved 2026-12-11 (владелец, чат: «Приступаем» — утверждение ADR-025/ADR-026 по
defaults, принятым ранее в тот же день, включая proc-macros для UniFFI). Черновик
подготовлен 2026-12-11. Основание: `docs/architecture/rust-core-migration-audit.md`
(proposed) §6.2–§6.3, §7 (R-1, R-2, R-6) и §10.3 (проект P-2). Запись в Decision Log
добавлена 2026-12-11 после утверждения.

## Context

- UniFFI 0.33.0 (MPL-2.0) генерирует bindings (Kotlin/JNA, Swift), но **generated
  bindings НЕ TurboModules** — для RN нужна hand-written обёртка (Rust-аудит R-1).
- JNI-ловушки: callback из Rust-потока в JVM без `AttachCurrentThread` = crash;
  JNI-типы маппятся не один-в-один (R-2).
- Требования UniFFI Kotlin: JNA ≥ 5.12.0, kotlinx-coroutines ≥ 1.6.4.
- iOS: staticlib + build rule + bridging header; на CI (ubuntu) iOS-сборка
  недоступна (R-6) — верификация отдельным этапом.
- Hard prerequisite device-смoke: RN Phase 2 (`apps/mobile` skeleton) — план есть,
  не исполнен (как в companion-плане).
- Контракт `TorrentEngine` (Schema-first, ADR-011 D2) проектируется в Фазе 1 плана
  `2026-12-11-rust-engine-plan.md`; FFI-контракт наследует его модели.

## Decision

1. **Схема контура:** `core/rust/crates/omp-ffi` (UniFFI proc-macros, ADR-025 решение 3)
   → generated bindings (Kotlin/JNA на Android, Swift на iOS) → **hand-written
   TurboModule-обёртка** (Kotlin) / Swift-адаптер (iOS) → RN TurboModules → JS/TS-слой.
   Generated bindings не экспонируются в RN напрямую.
2. **Sync-first FFI:** минимальный контракт Фазы 4 плана (init/start/stop, add/list/
   status по моделям `TorrentEngine`). Async — только при появлении реального
   потребителя; решение фиксируется здесь и в ADR-025 (R-2). Callback-протокол
   синхронный либо через TurboModule-events без Rust-threads в JVM-коде обёртки.
3. **JNI-правила:** `AttachCurrentThread` на каждом пути callback из Rust-потока;
   документ «UniFFI ≠ TurboModules + ловушки» пишется в Фазе 4 (R1-дока) до принятия
   контура; crash-free device smoke на S21 — гейт принятия (R-1).
4. **Зависимости Android:** JNA ≥ 5.12.0 и kotlinx-coroutines ≥ 1.6.4 добавляются
   только в Фазе 4 (где вводится контур), с обоснованием в PR; раньше — не добавлять
   (правило репозитория: зависимости без обоснования запрещены).
5. **iOS:** staticlib + bridging header; верификация — Фаза 6 плана (отдельный этап,
   Mac-раннер или локально у владельца — открытый вопрос ADR-025).
6. **Пререквизит smoke:** RN Phase 2 skeleton (`apps/mobile`); до его появления
   device-верификация FFI-контура невозможна (факт репозитория, 2026-12-11).

## Consequences

**Положительно:**
- RN получает TurboModules-совместимый контур без самодельного JNI-слоя;
- sync-first контракт исключает класс crash-ей R-2 до появления потребителя async;
- ловушки документированы и гейтятся smoke-тестом до принятия.

**Отрицательно / риски:**
- hand-written обёртка — ручной код с JNI-ловушками (R-1): митигция — R1-дока + smoke;
- двойная валидация контрактов (ajv TS + serde Rust, R-3): митигция — единая JSON
  Schema + общие fixture-наборы в CI (Фаза 1 плана);
- iOS-верификация отложена (нет ubuntu-раннера): митигция — Фаза 6, открытый вопрос.

## Открытые вопросы

- iOS-раннер (см. ADR-025).
- Появление async-потребителя → пересмотр решения 2 отдельным ADR-изменением.

## Связанные документы

- `docs/superpowers/plans/2026-12-11-rust-engine-plan.md` — Фазы 1, 4, 6.
- ADR-025 (Rust Core Stack) — toolchain, workspace, CI, лицензии.
- `docs/architecture/rust-core-migration-audit.md` (proposed) — R-1, R-2, R-6, P-2.
- ADR-011 D2 (Schema-first), ADR-022 D6 (TurboModules), ADR-024 (mobile engine strategy).