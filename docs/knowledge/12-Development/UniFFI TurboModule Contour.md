---
type: workflow
status: active
tags: [rust, ffi, uniffi, android, turbomodule, torrent-engine]
---

# UniFFI ≠ TurboModules: FFI-контур и ловушки

Документ-итог Фазы 4 (часть 1) плана
`docs/superpowers/plans/2026-12-11-rust-engine-plan.md`; обязательный
критерий выхода по ADR-026 (решение 3, «R1-дока»). План выполнения:
`docs/superpowers/plans/2026-12-11-rust-ffi-phase4.md`.

## Что построено (факты, 2026-12-11)

- `core/rust/crates/omp-ffi` — FFI-контур на UniFFI **0.33.0** (proc-macros,
  ADR-025 решение 3): `types.rs` (FFI-зеркала моделей контракта
  `contracts/torrent-engine` через `omp_engine::models`), `error.rs`
  (`FfiError`, rich-error, 1:1 с `EngineErrorCode`), `engine.rs`
  (trait `EngineBackend` + in-memory `StubEngine`), `api.rs`
  (UniFFI-объект `RustEngine`: initialize/start/stop/add_torrent/
  list_torrents/get_torrent_status/get_engine_status).
- 21 Rust-тестов (юнит + интеграционные: конверсии контракта, правила
  StubEngine, поверхность `RustEngine`); workspace `cargo test`,
  `cargo clippy --all-targets -- -D warnings`, `cargo fmt --check` — зелёные.
- Сгенерированные Kotlin bindings: `core/rust/bindings/kotlin/`
  (пакет `uniffi.omp_ffi`, JNA direct mapping), скоммичены как
  generated-артефакт; сгенерированы из скомпилированной host-библиотеки
  (library-режим): init-блок выполняет проверку contract API version и
  per-method checksums против загруженной библиотеки. Команды регенерации —
  ниже и в `core/rust/bindings/README.md`.
- Hand-written TurboModule-обёртка (перенесена в `apps/mobile`, задача 14):
  `apps/mobile/android/app/src/main/kotlin/com/omp/torrent/engine/`
  `OmpTorrentEngineModule.kt` — загрузка native-библиотеки + 7 методов 1:1;
  RN-классы не импортируются.
- Android cross-сборка: `core/rust/build-android-ffi.ps1` (NDK
  28.2.13676358, aarch64-linux-android). Факт: `libomp_ffi.so` 0.67 MB,
  ELF64 DYN, экспортированы все UniFFI-символы (checksum-функции,
  constructor, 7 методов, clone/free).
- librqbit НЕ подключён (Фаза 5 плана): FFI работает поверх `StubEngine`.

## R-1: Сгенерированные UniFFI bindings — НЕ TurboModules

UniFFI-генератор Produces plain JNA-фасад: `RustEngine` + data classes +
enum'ы + `FfiException`. У него нет:

- ReactContext и жизненного цикла RN-модуля;
- Codegen-спека (TS-типы, `NativeOmpTorrentEngineModule`,
  `TurboModuleRegistry.get`);
- JS-безопасных типов мостов (см. ловушку u64/ULong ниже);
- загрузки native-библиотеки в контексте Android-пакета (`jniLibs`).

Поэтому обёртка **hand-written и обязательна**: она — единственное место,
где RN-специфика (спека, маппинг типов, загрузка .so) изолирована от
машинно-генерированного кода, который перегенерируется целиком и не
редактируется руками. Обёртка создавалась в staging
(`bindings/turbomodule/`) до появления `apps/mobile` (ADR-026
решение 6); перенесена туда (задача 14). Перенос — не только смена
базового класса: обёртка принимает и возвращает UniFFI-типы (включая
records с `ULong`-полями), поэтому интеграция требует также Codegen-спеки
(TS-типы, мостовые конверсии) и подключения generated bindings к source set
приложения — полные шаги: `core/rust/bindings/turbomodule/README.md`
(CodeRabbit PR #25, thread 11).

## R-2: Sync-first FFI

Минимальный контракт — только синхронные вызовы (ADR-025 решение 6,
ADR-026 решение 2). Никаких async/callback/событий в минимуме:

- у каждого async-протокола на границей FFI есть цена: lifetime-менеджмент
  future'ов, callback-интерфейсы, потоковая дисциплина (см. ниже);
- потребителя событий пока нет (RN-скелета нет) — вводим при появлении
  реального консюмера (правило репозитория: никаких зависимостей и
  механизмов «про запас»).

Когда события появятся (Фаза 5, librqbit): `EngineEvent` из контракта +
callback-интерфейс UniFFI + обязательное правило ниже.

## JNI-правило: AttachCurrentThread (для Фазы 5)

Любой путь, где **Rust-поток вызывает JVM** (callback из librqbit-рантайма,
поток событий), обязан сначала attach-ить поток:

1. Держать `JavaVM` в `once_cell::sync::OnceCell<JavaVM>` (захват при init
   библиотеки).
2. В `on_thread_start` каждого рантайм-потока —
   `attach_current_thread_permanently()`.
3. Паттерн — uniffi book, «Advise on Rust → Java interop».

Пропуск attach = **краш JVM**, а не исключение. Текущий sync-first
контракт Rust-в-JVM вызовов не имеет, поэтому правило пока неактивно —
оно закреплено здесь и в комментариях обёртки, чтобы не потерялось.

## Зависимости RN-стороны (полы, ADR-026 решение 4)

- **JNA ≥ 5.12.0** — требуется сгенерированными bindings (импорты только
  `com.sun.jna.*` + JDK; подтверждено анализом сгенерированного файла). На
  Android — **AAR-координата** (`net.java.dev.jna:jna:<version>@aar`):
  обычный JAR не содержит ARM64 `libjnidispatch.so`, без которого
  `Native.register` не работает (CodeRabbit PR #25, thread 7).
- **kotlinx-coroutines ≥ 1.6.4** — НЕ нужны sync-first поверхности;
  становятся актуальными только с async/событиями (R-2). Полы зафиксированы
  здесь, чтобы не потерялись при создании `apps/mobile`.

Обе зависимости добавляются в `apps/mobile` (gradle), не в Rust-workspace.

## Платформенный минимум снят: `java_8_compatible` (без API 28)

Стандартный uniffi clone-путь вызывает `Reference.reachabilityFence` —
API доступен с **Android API 28**. Данные bindings сгенерированы с
`java_8_compatible = true` из `core/rust/crates/omp-ffi/uniffi.toml`
(секция `[bindings.kotlin]`; плоский ключ в корне файла генератором
игнорируется): вместо reachabilityFence используется @Volatile-поле
(upstream-шаблон: «achieves the same thing at the cost of some
performance»), поэтому bindings не накладывают минимума API 28
(Android TV на API 26–27 работает). Побочный эффект: очистка объектов
идёт напрямую через JNA-cleaner вместо runtime-checked
`java.lang.ref.Cleaner` (JNA и так обязательная зависимость). При
регенерации `uniffi.toml` удалять нельзя — без него минимум API 28
вернётся. История: CodeRabbit PR #25, thread 2 — изначально
задокументировано как открытый minSdk-пункт; закрыто решением
владельца 2026-12-11 (применить флаг).

## Ловушка u64 → ULong → JS number

Rust `u64` (rates, sizes) в Kotlin = `kotlin.ULong`. RN JS-мост
конвертирует числа в IEEE-754 double: значения **> 2^53 теряют точность
молча**. Для torrent-размеров это реально (2^53 байт = 9 ПБ; гонящиеся
u64-счётчики — тем более). Решение при появлении JS-поверхности: в
TurboModule-спеке маппить u64 в string (или число с документированным
порогом) — НЕ передавать `ULong` через мост как есть. Тестами не
ловится: только ревью/спека.

## Лицензия: MPL-2.0 (ADR-025 решение 5)

UniFFI 0.33.0 — MPL-2.0, file-level copyleft. Факты: библиотека
подключается через `core/rust/Cargo.lock` (crates.io, crate `uniffi`
0.33.0); исходники покрытых файлов — mozilla/uniffi-rs (тот же тег 0.33.0
на crates.io и GitHub). Получатели могут получить покрытые исходники из
crates.io / github.com/mozilla/uniffi-rs. Юридический вывод о том,
выполняется ли source offer распространением артефактов OMP, — за legal
треком; этот документ фиксирует только источники и путь их получения
(CodeRabbit PR #25, thread 12). Смена версии UniFFI — отдельное решение
владельца (пин 0.33.0, ADR-025 решение 3).

## Статус device-смoke (честно)

Device-смoke Фазы 4 **отложен решением владельца 2026-12-11**: hard
prerequisite — скелет `apps/mobile` (ADR-026 решение 6), который создаётся
по отдельному плану `docs/superpowers/plans/2026-12-11-mobile-rn-phase2.md`.
Верифицировано в этом PR: Rust-тесты (21), clippy/fmt, факт генерации
bindings, cross-сборка .so + анализ ELF/символов. НЕ верифицировано:
компиляция Kotlin, загрузка .so на устройстве, JNI-вызовы — всё это
смoke-задачи после `apps/mobile`.

**Обновление 2026-12-13 (Фаза 5, задача 15):** device-смoke выполнен на
`R5CR102C5AA` (SM-G998B, Android 15): stage 1 — StubEngine-контур при feature
`librqbit` OFF (lifecycle 15/15, crash-free); stage 2 — реальный librqbit-адаптер
при feature ON (add → metadata 2.2–3.5 s, fastresume, lifecycle 15/15 + restore 7/7 +
sustained 10/10). Компиляция Kotlin, загрузка .so, JNI-вызовы — верифицированы.

## Команды (воспроизводимость)

Регенерация Kotlin bindings (рабочий каталог `core/rust/`, Windows host):

```pwsh
cargo install --locked uniffi --version 0.33.0 --features cli --bin uniffi-bindgen
$hostTriple = (rustc -vV | Select-String '^host: ').Line.Split(' ')[1]
cargo build -p omp-ffi --release --target $hostTriple --target-dir target   # host cdylib: target/<triple>/release/omp_ffi.dll; --target пинит host-triple (защита от CARGO_BUILD_TARGET), --target-dir пинит корень target (защита от CARGO_TARGET_DIR)
if ($LASTEXITCODE -ne 0) { throw "cargo build failed - not generating bindings" }
uniffi-bindgen generate "target/$hostTriple/release/omp_ffi.dll" --language kotlin --out-dir bindings/kotlin
# опционально: java -jar ktlint.jar -F bindings/kotlin/uniffi/omp_ffi/omp_ffi.kt
```

Library-режим (генерация из скомпилированной библиотеки), а не `src:omp-ffi`:
uniffi-bindgen 0.33.0 в src-режиме намеренно пропускает сравнение
per-method checksums (`skip_checksum_checks = true` в loader.rs), поэтому
только library-режим даёт реальную checksum-защиту. Подробности —
`core/rust/bindings/README.md`.

Android-сборка cdylib (рабочий каталог — корень репозитория; скрипт сам
переходит в `core/rust/`):

```pwsh
pwsh -File core/rust/build-android-ffi.ps1   # -> core/rust/target/aarch64-linux-android/release/libomp_ffi.so
```

## Ссылки

- ADR-026 `docs/knowledge/11-ADR/ADR-026 Mobile FFI Contour.md` (approved)
- ADR-025 `docs/knowledge/11-ADR/ADR-025 Rust Core Stack.md` (approved)
- `docs/knowledge/03-Core/Rust Core.md` — модуль
- `core/rust/bindings/README.md`, `core/rust/bindings/turbomodule/README.md`
- Контракт: `contracts/torrent-engine/` (Schema-first, ADR-011 D2)