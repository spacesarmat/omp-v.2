---
type: adr
id: ADR-028
status: approved
date: 2026-12-14
decision_owner: spacesarmat (repository owner)
tags: [adr, ci, caching, github-actions, gradle, android, rust]
---

# ADR-028: CI Caching Strategy — кэши GitHub Actions без ослабления проверок

## Status

Approved 2026-12-14 (владелец, чат: «Да, оформи»; выбор отдельного cache-шага
— «1», тот же день). Реализовано: PR #36 (merge `01c1630`, Gradle build cache
для `mobile-android`), PR #37 (merge `960fcee`, удаление мёртвого push-триггера).
Верификация cold→warm двумя ранами — в PR #36.

## Context

- Джоб `mobile-android`: шаг «Build debug APK» съедал ~203 s из 211 s рантайма
  (baseline run 49216046713, цитата из комментария ci.yml) — почти всё время
  уходило на скачивание `gradle-9.4.1-bin.zip` и загрузку зависимостей с нуля.
- Встроенный кэш setup-java (`cache: gradle`) кэширует wrapper + dependency
  cache, но его ключ хэширует только gradle config-файлы, а post-шаг пропускает
  сохранение при exact-hit (проверено: run 49225034207 — «Cache hit ... not
  saving cache»), поэтому Gradle build cache (`build-cache-1`), записанный
  во время рана, до следующего раннера не доезжает.
- Rust-джобы (`rust`, `rust-librqbit`) уже имели кэши `target/` (ADR-025) и
  общий registry-кэш по хэшу `Cargo.lock`; действующая схема ключей
  `rust-target-off-*` / `rust-target-librqbit-*` / `cargo-registry-*`.
- Ограничения владельца: проверки CI не ослаблять; только GitHub-owned /
  owner-owned / SHA-pinned actions; кэш — не источник истины (при промахе
  полная пересборка).

## Decision Drivers

- Сокращение wall-clock CI (особенно `mobile-android`).
- Независимость кэша зависимостей от правок ci.yml.
- Прозрачность: каждая схема кэширования верифицируется двумя ранами
  (cold → warm).
- Лимит репозиторного кэша 10 GB — нужен процесс гигиены.

## Considered Options

- **A. Ротация `cache-dependency-path` у setup-java** — отвергнута владельцем:
  заменяет дефолтные glob-ы и связывает 1.1 GB dependency-кэша с правками
  ci.yml (каждая правка gradle-конфигов сбрасывала бы кэш зависимостей).
- **B. Отдельный шаг `actions/cache` для `~/.gradle/caches/build-cache-1`** —
  выбрана (владелец, «1»): не трогает dependency-кэш, ключ по коммиту,
  restore-keys для warm-start.
- **C. Полагаться только на встроенный кэш setup-java** — недостаточно: build
  cache не персистится (см. Context).

## Decision

1. **setup-java `cache: gradle`** (temurin JDK 21) — wrapper-дистрибутив +
   dependency cache (`~/.gradle/caches`), без изменений.
2. **Отдельный шаг «Cache Gradle build cache»** (`actions/cache@v6.1.0`,
   SHA-pinned): path `~/.gradle/caches/build-cache-1`,
   key `gradle-build-cache-${{ runner.os }}-${{ github.sha }}`,
   restore-keys `gradle-build-cache-${{ runner.os }}-`. В pull_request
   `github.sha` — синтетический merge-коммит, поэтому ключ фактически
   «на срез head+base»; restore-keys покрывает сдвиг base.
3. **`--build-cache`** на шаге «Build debug APK» — переиспользование task
   outputs между ранами.
4. **Rust-кэши без изменений**: `rust-target-off-*` / `rust-target-librqbit-*`
   (ключ по хэшам Cargo.lock/Cargo.toml/rust-toolchain.toml) + общий
   `cargo-registry-*` (ключ по хэшу Cargo.lock).
5. **Платформенное поведение зафиксировано**: кэши GitHub Actions изолированы
   по `ref` рана-создателя. Прогон одного PR не видит кэши чужих PR
   (проверено: поле `ref` в Cache API — `refs/pull/36/merge` против
   `refs/pull/37/merge`); кэши, сохранённые push-раном в `main`, видны
   PR-ранам (проверено хитами run #37); внутри одного PR все раны делят один
   ref → restore-keys подхватывает собственную предыдущую запись. Первый
   прогон нового PR может быть холодным (кэши чужих PR не видны), но при
   наличии свежего main-кэша warm-start'ится от него через restore-keys —
   принято как есть.
6. **Гигиена кэша** (2026-12-14): удалено 108 мёртвых записей (~3.9 GB):
   кластер старого setup-gradle от 04.12 (96 шт), pnpm-store (шаг удалён ещё
   в PR #35), старая схема `rust-target-Linux-*` (6 шт) и 5 записей-дубликатов
   с идентичными ключами (старые пары, вытесненные свежими). Осталось 9
   записей ~2.17 GB из 10 GB; рост ~7 MB на merge-коммит ограничен
   LRU-эвикцией.
7. **Проверки не ослаблены**: все 5 джобов остаются required; все actions
   SHA-pinned; кэш никогда не источник истины.

## Consequences

**Положительно:**
- `mobile-android` warm: 123 s против cold 140 s; 22 задачи FROM-CACHE
  (включая compileDebugKotlin/dexBuilderDebug); «Build APK» 91 s против 109 s
  (верификация PR #36, два ранa);
- dependency-кэш (1.1 GB) не зависит от правок ci.yml;
- механизм build-cache подтверждён в проде: после каждого merge в main
  появляется свежая запись (напр. `gradle-build-cache-Linux-960fcee1…`).

**Отрицательно / риски:**
- первый прогон нового PR потенциально холодный (изолиция по ref; warm-start от свежего main-кэша через restore-keys возможен) — accepted;
- ~7 MB на merge-коммит + main-ран; при 2.17/10 GB и LRU давления нет;
- ключ build-cache = synthetic merge commit: при смене base в merge-окне ключ
  «устаревает», но restore-keys перекрывает.

## Security and Platform Impact

- В кэшах нет секретов: build-cache — только скомпилированные task outputs;
  registry — публичные крейты; setup-java — дистрибутив JDK.
- Платформенного impact нет: изменения только в `.github/workflows/ci.yml`.

## Implementation / Migration

- PR #36 (`01c1630`): build-cache шаг + верификация cold→warm; CodeRabbit
  finding (ci.yml:229) закрыт dedicated-шагом (коммит `c3c173d`).
- PR #37 (`960fcee`): push-триггер сокращён до `[main]` (мёртвый
  `feat/apps-mobile-skeleton` удалён).
- Чистка кэшей: `gh api -X DELETE .../actions/caches/<id>`, 108 записей,
  0 ошибок; safety-проверки перед удалением (ни одного живого ключа в списке).

## Открытые вопросы

- Path-filtering для docs-only PR (чтобы PR только с docs/knowledge/ не гоняли
  полный CI) — отложен владельцем 2026-12-14 (меняет поведение
  required-checks).

## Related Documents

- ADR-025 (Rust Core Stack, approved) — CI-джоб `rust` + кэш `target/`.
- `.github/workflows/ci.yml` — строки 184–227 (setup-java + build-cache),
  79–98 / 132–150 (rust/cargo кэши).
- PR #36, PR #37 (spacesarmat/omp-v.2).
- [[11-ADR/Decision Log|Decision Log]].