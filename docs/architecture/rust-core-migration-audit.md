---
type: audit
status: proposed
date: 2026-12-11
tags: [architecture, rust, core, migration, uniffi, turbo-modules, mobile, audit]
---

# Аудит: миграция бизнес-логики на Rust Core (ТЗ «OMP v.2 — Переход на Rust Core», Phase 1)

Основание: ТЗ владельца «OMP v.2 — Переход на Rust Core» (2026-12-11, выдано в чате;
в репозитории отсутствует — см. §10.4, follow-up F-4). Область Phase 1: **только аудит**.
Исходный код, зависимости и конфигурация не изменялись; единственный записанный файл —
этот документ. Реализация, новые зависимости, перенос файлов и изменение существующих
контрактов/конфигов без отдельного разрешения владельца запрещены; после отчёта — остановка.

Ключевые рамки ТЗ (приняты как вход, не пересматриваются в этом аудите):

- Rust Core — мобильная бизнес-логика; интеграция в RN через UniFFI/TurboModules.
- TV остаётся TypeScript/Preact; WASM **не** используется.
- Целевая структура `core/rust/` + `packages/bindings/` — **ориентир для оценки**, а не
  directive к переносу пакетов (см. §6.1).

Связанные утверждённые документы: `docs/architecture/hybrid-torrent-engine-audit.md`
(approved 2026-12-11; резервный локальный Rust Engine, `core/rust/` проходит
architecture-checks), `docs/architecture/react-native-migration-audit.md` (approved
2026-12-11; Фазы 2–7 мобильной миграции), ADR-011 (Core stack), ADR-022 (RN), ADR-023
(мобильное хранилище), SPEC-CORE-P1 (approved).

## 0. Метод и референции

- Рабочий checkout: worktree `omp-v.2-mobile`, ветка `feat/mobile-rn-skeleton`. Факты
  собраны на HEAD `287dfd2` research-субагентом (read-only бриф с path:line-ссылками);
  ключевые утверждения лично перепроверены через shell (package inventory, изоляция
  `apps/client`, ALLOWED_TOP_DIRS, .gitignore, чистота дерева). Последующие коммиты
  `e493cf1` и `6a5f1db` тронули только два документа (правки CodeRabbit в PR #19) —
  фактическая картина кода не изменилась.
- Внешние факты о библиотеках верифицированы лично 2026-12-11 (crates.io API,
  registry.npmjs.org, исходники CLI; источники в §10.5).
- обязательное чтение выполнено: `docs/knowledge/README_FIRST.md`,
  `docs/knowledge/AGENTS.md`, `docs/knowledge/00-Dashboard/OMP Dashboard.md`,
  относящиеся ADR и спеки.
- Примечание к ТЗ: в ТЗ указан путь `knowledge/README_FIRST.md`; фактический путь —
  `docs/knowledge/README_FIRST.md` (ADR-001, knowledge vault живёт в `docs/knowledge/`).
  Расхождение учтено, на существование документов не влияет.

## 1. Текущая архитектура

Технические якоря (Dashboard:29–31, Architecture Overview:15–21):

- TV/desktop: TypeScript + Preact + Vite (`apps/client`, `@omp/client` — реальный код,
  45 файлов src, 122 теста; single-chunk build, target chrome53).
- Mobile: React Native + Hermes (ADR-022, approved 2026-12-11); `apps/mobile` **ещё не
  существует** — bare RN-проект planned в `docs/superpowers/plans/2026-12-11-mobile-rn-phase2.md`
  (status: proposed, PR #19).
- Desktop: Tauri 2 (scaffold `apps/desktop/` — README-only).
- Backend: Go (Phase 4; `backend/` — README-only scaffold).
- Shared-слой: `core/*` и `contracts/*` — pnpm-workspace пакеты `@omp/*` (ADR-011 D1).

Состояние Core (Dashboard:44–45, подтверждено кодом):

- Phase 0 — Foundation: выполнено.
- Phase 1 — Core: выполнено (PR #5, merge 2026-12-08): contracts, diagnostics,
  module-manager, event-bus, integration tests.
- Phase 2 — Client: Roadmap:23–27 отмечает выполненным (skeleton-срез,
  `feat/client-app-shell`, 2026-12-10), но Dashboard:46 устарел («Phase 2 и далее: не
  начаты») — discrepancy D-2 (§10.1).
- Rust-кода в репозитории **ноль**: 0 файлов `Cargo.toml`/`*.rs`/`rust-toolchain`/`.wasm`
  (filesystem + git grep); все содержательные упоминания Rust — документация (desktop
  `mdns-sd` в ADR-018/Platform Strategy; резервный движок в hybrid-аудите); единственное
  вхождение субстринга «rust» в коде — «untrusted» (settings.ts:45). TurboModule
  упоминается также в утверждённом ADR-022:61; UniFFI — только в forward-looking текстах
  планов/аудитов. `.gitignore:31–32` уже содержит
  заготовку «# Rust / Tauri» + `target/`.

CI (`.github/workflows/ci.yml` — единственный workflow, 2 job'а):

- `architecture-checks`: `node tools/ci/architecture-checks.mjs` (без зависимостей).
- `test`: corepack → `pnpm install --frozen-lockfile` → lint → build → test.
- Rust-джобов нет; mobile-джобов нет (планируется Task 4 RN-плана).

## 2. Существующие модули (пакеты workspace)

Workspace-globs (`pnpm-workspace.yaml`): `contracts/*`, `core/*`, `tests/*`, `apps/*`.
Итого **7 пакетов, все с реальным кодом** (ни один не README-only внутри workspace):

| Пакет | Путь | Состав | Тесты (`it(`) | Роль |
|---|---|---|---|---|
| `@omp/client` | `apps/client` | 33 .ts/.tsx + тесты | 122 | TV/desktop UI (Preact) |
| `@omp/event-contracts` | `contracts/events` | schema + ajv-валидатор + codegen | 9 | EventEnvelope contract |
| `@omp/module-contracts` | `core/contracts` | schema + ajv-валидатор + codegen + lifecycle | 16 | ModuleManifest contract, 9 состояний |
| `@omp/diagnostics` | `core/diagnostics` | Logger/ConsoleLogger/NOOP/OmpError/ErrorRecorder | 10 | Логирование и ошибки |
| `@omp/event-bus` | `core/event-bus` | EventBus (sync fire-and-forget) | 9 | Контролируемая доставка событий |
| `@omp/module-manager` | `core/module-manager` | registry/resolve/lifecycle | 36 | Регистрация, topological resolve, lifecycle |
| `@omp/tests-integration` | `tests/integration` | 2 интеграционных теста | 2 | Phase 1 smoke + import guard |

Итого ~82 теста в core/contracts/tests + 122 в client.

**Вердикт по 6 пакетам из ТЗ: все существуют ровно с теми именами, что указаны в ТЗ,
и содержат реальную реализацию** (не scaffold). Нюанс пути: `@omp/module-contracts`
живёт в `core/contracts/`, а не в `contracts/` (ТЗ это не оговаривает).

Scaffold-only каталоги (README-only, **не считать реализованными функционалом**):
`contracts/api`, `core/composition`, `core/permissions`, `tests/{architecture,contracts,e2e,fixtures,unit}`, `apps/{android,desktop,ios,tv}`, `platform/`, `plugins/`, `modules/`,
`backend/`, `infrastructure/`. `test-app/` — device harness мокапа каталога (PR #18),
вне product runtime.

Устаревшая метаданные (discrepancy D-3, §10.1): README-файлы `core/contracts`,
`core/diagnostics`, `core/event-bus`, `core/module-manager`, `apps/client` и
`omp.project.json` (`stage: starter-scaffold`, `implementationStatus: not-implemented`)
всё ещё заявляют «scaffold only / not-implemented» при наличии кода.

## 3. Межмодульные зависимости

Граф (grep-verified; совпадает с SPEC-CORE-P1:42–48 и ADR-011; циклов нет):

```
@omp/event-bus      ──> @omp/event-contracts, @omp/diagnostics
@omp/module-manager ──> @omp/module-contracts, @omp/diagnostics (+ semver)
@omp/tests-integration ──> все пять core/contracts-пакетов
@omp/event-contracts, @omp/module-contracts, @omp/diagnostics ──> без workspace-зависимостей
@omp/client         ──> ИЗОЛИРОВАН: ни workspace-зависимостей, ни @omp/* импортов
```

Существенный факт для миграции (discrepancy D-5): **`apps/client` не потребляет ни один
из core/contracts-пакетов** — сейчас единственные потребители core-пакетов —
`@omp/tests-integration` и сами пакеты. То есть «ядро» пока не связано с presentation
слоем вообще; перенос его логики в Rust не сломает ни одного существующего импорт-пути
в UI.

Правила слоёв (Dependency Rules:9–15, Modularity Principles:20–25): UI не определяет
доменную модель; модули используют только публичные contracts; запрещены циклы и импорт
внутренностей соседних модулей; Event Bus не заменяет синхронный API.

## 4. Текущие API-контракты

Schema-first (ADR-011 D2): source of truth — JSON Schema draft 2020-12; TS-типы
генерируются (json-schema-to-typescript) и **не коммитятся** (`.gitignore:66`
`**/src/generated/`); codegen зацеплен в `build`/`test` обоих contracts-пакетов.

1. **EventEnvelope** (`contracts/events/schemas/event-envelope.schema.json`):
   required `type, schemaVersion, source, timestamp`; reverse-DNS pattern; `schemaVersion`
   integer ≥1 (версионирование через data-поле, не через schema-ключ); опционально
   `id` (uuid), `payload`, `correlationId`; `additionalProperties: false`.
   Рантайм-валидация: ajv 2020 + ajv-formats, `strict: true`, компиляция при загрузке
   модуля; boundary guard против class-instances/массивов.
2. **ModuleManifest** (`core/contracts/schemas/module-manifest.schema.json`):
   required `id, version, apiVersion, platforms, entryPoint`; semver строгий;
   platforms — enum 8 значений; `entryPoint` `^\./[^/].*\.(js|mjs)$`; `signature`
   зарезервирован (ADR-008), в Phase 1 не проверяется. Lifecycle: 9 состояний,
   таблица переходов (`LIFECYCLE_TRANSITIONS`/`canTransition`).
3. **Внутренние API пакетов**: `EventBus.subscribe/publish/handlerCount` (publish
   валидирует envelope; изоляция handler'ов с зафиксированным исключением: если handler бросит неприводимый к примитиву объект (напр. `Object.create(null)`), `String(reason)` в `#recordHandlerError` (event-bus.ts:114) бросит TypeError — publish прервётся и пропустит остаток очереди); `ModuleManager.register/resolve/initialize/start/stop` (timeout 5000 ms/фаза, коды ошибок
   `MANIFEST_INVALID`/`PLATFORM_INCOMPATIBLE`/`API_INCOMPATIBLE`/`DUPLICATE_ID`/
   `CYCLE_DETECTED`/`TIMEOUT`/`INVALID_TRANSITION`/...); `Logger`/`OmpError`/
   `ErrorRecorder` (ring buffer 100).

Ключевое свойство для Rust-миграции: **контракты language-agnostic по замыслу**
(ADR-011 context: «события пойдут через WebSocket — контракты должны быть
переиспользуемы между языками»; Go-backend переиспользует те же схемы в Phase 4).
JSON Schema → независимая валидация на любой стороне (ajv в TS, serde в Rust) —
штатный сценарий, не изобретение. Оговорка: serde покрывает структуру типов, но не
все constraints схемы (напр. `format: date-time`: plain-`String`-поле примет
«yesterday», что ajv+ajv-formats отвергает) — R1/R2 требуют явной валидации
формат-ограничений на Rust-стороне (crate-валидатор или эквивалентные ручные
проверки; выбор — в ADR-проекте), дополнительно к parity-тестам.

Ограничение ADR-011 D5 / SPEC-CORE-P1:119–120: рантайм-код `core/*` и `contracts/*` —
чистый TS без `node:*`/DOM (ESLint-enforced, eslint.config.js:30–46). Rust-код в
`core/rust/` (без package.json) под это правило не попадает и его не нарушает —
прецедент зафиксирован в hybrid-аудите (§2.4): вложенный `core/rust/` проходит
architecture-checks (check 3 проверяет только top-level каталоги; `core` в allowlist).

## 5. Карта миграции (REUSE / ADAPT / MIGRATE / KEEP / REWRITE / REMOVE)

Легенда: REUSE — использовать как есть без изменений; ADAPT — потребует доработки/
моста под Rust-контур; MIGRATE — логику перенести в Rust; KEEP — оставить в TS без
изменений (в т.ч. «не трогать»); REWRITE — переписать заново; REMOVE — удалить.
Все решения ниже — **предложения аудита**; архитектурные решения принимаются владельцем
(ADR-проекты в §10.3), unilateral decisions не делаются.

| Компонент | Решение | Обоснование |
|---|---|---|
| `@omp/event-contracts` (схемы) | **REUSE** | JSON Schema — source of truth, language-agnostic (ADR-011 D2). Схемы не переносить и не копировать. |
| `@omp/event-contracts` (ajv-валидатор, TS) | **KEEP** для TV/desktop; **ADAPT** для mobile-контура | На TV/desktop ajv остаётся как есть. В Rust-контуре валидация EventEnvelope нужна на стороне Rust (serde) из той же схемы; TS-валидатор остаётся для TV/desktop и кросс-языковых тестов. Риск `new Function` на Hermes (ajv) закрыт планом PR #19 (smoke + fallback precompile); Rust-валидация его НЕ снимает: TS EventBus импортирует `@omp/event-contracts` в runtime (event-bus.ts:1, `validateEventEnvelope`), AJV компилируется при загрузке модуля — smoke-тест и precompile-fallback остаются обязательными prerequisite'ами пути R3. |
| `@omp/module-contracts` (схемы + lifecycle) | **REUSE** (схемы) + **ADAPT** (lifecycle-таблица в Rust) | Таблица переходов 9 состояний — чистая логика, переносима в Rust 1:1; нужна только кросс-языковая сверка (единый источник — schema + документированная таблица). |
| `@omp/diagnostics` | **ADAPT** | Контракт `Logger`/`OmpError` остаётся TS (потребители — JS-сторона). Rust-стороне нужен мост: структурированные события (tracing/log) → TS Logger через TurboModule-колбэк. Сам TS-пакет не меняется. |
| `@omp/event-bus` | **ADAPT** (открытый вопрос Q-1) | EventBus — sync in-process доставка на JS-стороне; её не «миграция в Rust», а граница: Rust-ядро **эмитит** envelopes через FFI-колбэк, JS-сторона доставляет через существующий EventBus. Гарантии доставки между языками (порядок, backpressure, async) — не определены; решение за владельцем (ADR-проект P-3). |
| `@omp/module-manager` | **KEEP** (TS) | Lifecycle модулей — application-слой (Modularity Principles:38; SPEC-CORE-P1 non-goals: plugin entry-point loading — app layer). Rust Core в Phase 1 — библиотека бизнес-логики, а не хост модулей; перенос manager'а в Rust не имеет потребителя и только удвоил бы поддержку. Пересмотреть, когда Rust-ядро обрастёт собственными модулями (горизонт: после Phase R4+, §8). |
| `@omp/tests-integration` | **ADAPT** | Добавить кросс-языковые contract-тесты: один fixture-набор JSON → одна и та же валидация в TS (ajv) и Rust (serde); import-guard расширить на `core/rust/` (запрет случайных TS-импортов Rust-артефактов). |
| `@omp/client` (apps/client) | **KEEP** | TV/desktop не затрагиваются ТЗ явно; пакет изолирован от core (§3) — миграция на него не влияет. |
| Scaffold-каталоги (`core/composition`, `core/permissions`, `contracts/api`, `platform/`, `plugins/`, `modules/`, `backend/`, `infrastructure/`, `tests/*` без package.json, `apps/{android,desktop,ios,tv}`) | **KEEP** (как scaffolds) | Не реализованы; миграция не даёт им нового смысла. `apps/{android,ios}` уже помечены «Superseded (ADR-022)». |
| TS-ядро целиком (event-bus + module-manager + diagnostics как рантайм mobile) | **НЕ MIGRATE в Phase 1** | ТЗ — про мобильную **бизнес-логику**, а не про перенос инфраструктурного ядра. Инфраструктурные пакеты уже чистый TS без Node/DOM (ADR-011 D5) и работают в web-view/Tizen-контексте. Массовый перенос = scope creep и удвоение поддержки без потребителя. |
| Rust-код | **NEW** (`core/rust/`) | Единственный новый код Phase-миграции; создаётся только после разрешения владельца (Phase R0, §8). |

Итог: **ни один существующий пакет не требует REWRITE или REMOVE**; миграция — это
ADD (Rust-ядро) + ADAPT (мосты и кросс-язычные тесты) + KEEP (всё остальное).

## 6. Целевая архитектура (оценка ориентира ТЗ)

### 6.1 Структура каталогов

ТЗ предлагает `core/rust/` + `packages/bindings/`. Оценка:

- **`core/rust/` — принять.** Проходит architecture-checks (check 3: top-level `core`
  в allowlist, содержимое не проверяется; `target/` уже в SKIP_DIRS и в .gitignore);
  формально матчится glob `core/*`, но без package.json не станет workspace-пакетом;
  прецедент описан в hybrid-аудите (§2.4).
  Внутри — cargo workspace: `core/rust/crates/*` (например `omp-core`, `omp-contracts`,
  `omp-ffi`).
- **`packages/bindings/` — не принимать в виде top-level каталога без решения владельца.**
  `packages` **нет** в ALLOWED_TOP_DIRS (architecture-checks.mjs:24–30) — новый top-level
  каталог уронит check 3 до правки allowlist; также не покрыт pnpm-workspace globs
  (что для чистого Rust-кода не проблема, но фрагментирует структуру). Альтернативы:
  - **(а, рекомендуется)** держать bindings внутри `core/rust/` (напр.
    `core/rust/crates/omp-ffi/` + сгенерированные Kotlin/Swift-обвязки в
    `core/rust/bindings/` или в `apps/mobile/android|ios` на этапе генерации) — ноль
    изменений CI-скрипта;
  - **(б)** добавить `packages` в ALLOWED_TOP_DIRS + pnpm-workspace при появлении
    JS-обёрток поверх bindings — только через ADR-проект и явное разрешение владельца.
  Решение — открытый вопрос Q-2 (§10.2); аудит не переносит ничего самостоятельно.

### 6.2 Технический стек Rust-контура (предложение, требует ADR «Rust stack»)

Факты, верифицированные 2026-12-11 (crates.io):

- **UniFFI 0.33.0**, лицензия MPL-2.0. UDL или proc-macros; async — нативно через
  foreign futures (внешний runtime драйвит future; Rust event loop не обязателен —
  futures.md v0.33.0); feature `tokio` — опциональная надстройка для Tokio futures
  с явным per-function opt-in (`#[uniffi::export(async_runtime = "tokio")]`).
  Платформенная поддержка: Kotlin (Android) и Swift (iOS) — полная, из коробки.
- Kotlin-сторона: требуются **JNA ≥ 5.12.0** и **kotlinx-coroutines ≥ 1.6.4**; для
  callback'ов из Rust-потоков в JNI нужен **AttachCurrentThread** (иначе crash).
- Swift-сторона: статическая библиотека (staticlib) + build rule + bridging header.
- **Критично: сгенерированные UniFFI bindings — НЕ TurboModules.** Нужен hand-written
  TurboModule-обёртка-слой в `apps/mobile` (по ADR-022 New Architecture:
  Fabric/TurboModules/JSI). Это отдельный ручной код, а не артефакт codegen.
- **Tokio 1.54.1** (MIT, MSRV 1.85); **SQLx 0.9.1** (MIT OR Apache-2.0, **MSRV 1.94**) —
  если storage пойдёт через SQLx (ADR-023: SQLite за TurboModule), выбор тулчейна
  определяется MSRV 1.94+; расхождение MSRV между tokio и sqlx не блокирует (общий
  toolchain ≥ 1.94), но фиксируется в ADR.
- Лицензионный трек (hybrid-аудит §1, решение владельца 2026-12-11): D-A — встраивание
  TorrServer в мобильные приложения — основное направление, но гейты ADR-015 D3 открыты
  (отдельное юрзаключение по GPL-3.0 + отдельный ADR-024); D-B — локальный Rust Engine
  (librqbit) — запасной вариант, spike не входит в текущий план. Этот аудит не принимает
  лицензионных решений и не трогает ADR-015/ADR-024.

### 6.3 Целевой поток на mobile

```
apps/mobile (RN, TS)
  └─ TurboModule wrapper (hand-written, apps/mobile/src/platform/)
       └─ UniFFI bindings (generated) ── FFI ──> core/rust (cargo workspace)
            ├─ omp-contracts: serde-валидация из тех же JSON Schema
            ├─ omp-core: бизнес-логика (первая функция — после ADR, §8)
            └─ tracing/log ──> FFI-колбэк ──> @omp/diagnostics Logger (TS)
JS-сторона: @omp/event-bus (TS) — приём и доставка envelopes, без изменений семантики
TV/desktop: без изменений (TS/Preact + существующие контракты)
```

WASM не используется (рамка ТЗ); FFI — прямой UniFFI (JNA/JNI на Android, staticlib на
iOS).

## 7. Риски

| # | Риск | Severity | Митигация |
|---|---|---|---|
| R-1 | Сгенерированные UniFFI bindings ≠ TurboModules: hand-written обёртка — ручной код с JNI-ловушками (AttachCurrentThread, JNI-типы) | High | Отдельный Phase R1 «bindings spike» с device smoke на S21 до принятия решения; зафиксировать в ADR «Rust stack» |
| R-2 | Async-сложность: UniFFI async работает через foreign futures (Rust event loop не обязателен); Tokio-фича — опциональный per-function opt-in; callback из Rust-потока в JNI без AttachCurrentThread = crash | High | Синхронный FFI-контракт в R1; async — только если появится реальный потребитель; документировать в ADR |
| R-3 | Двойная валидация контрактов (ajv TS + serde Rust) может разъехаться | Medium | Единый source of truth — JSON Schema; кросс-языковые contract-тесты на одном fixture-наборе (ADAPT tests-integration, §5); CI-джоб с cargo test + vitest |
| R-4 | Toolchain/CI cost: Rust-джобы (cargo fmt/clippy/test) удлиняют CI; MSRV-фиксация (SQLx требует ≥1.94) | Medium | Отдельный job с кэшем target/ (SKIP_DIRS уже учитывает); MSRV зафиксировать в ADR; не блокировать main-прогон на спорных линтах |
| R-5 | Scope creep: «перенести ядро в Rust» вместо «мобильная бизнес-логика» | High | Карта миграции §5: infrastructure-пакеты KEEP; каждая новая Rust-функция — только через ADR/этап с приёмкой |
| R-6 | iOS-сборка: staticlib + build rule + bridging header — трение в Xcode-конвейере; на CI (ubuntu) iOS-сборка недоступна | Medium | R1 на Android-first (S21 уже есть); iOS-верификация — отдельный этап с Mac-раннером или локально владельцем |
| R-7 | Производительность/размер: утверждения об ускорении не верифицированы в этом репозитории | Low | Не заявлять benefit до замеров; acceptance-критерий §9 не включает performance-claims |
| R-8 | Hermes/ajv `new Function` (существующий риск RN-плана) | Low (уже митигирован) | Plan PR #19 Task 3: smoke на устройстве + fallback AJV standalone precompile; Rust-валидация (serde) не снимает риск с mobile-пути R3: TS EventBus импортирует ajv-валидатор в runtime (event-bus.ts:1) — smoke + precompile-fallback остаются prerequisite'ом R3 |
| R-9 | Лицензии: GPL-трек (embedded TorrServer) не решён | Deferred | Вне области Phase 1 по решению владельца 2026-12-11; UniFFI MPL-2.0 / tokio MIT / SQLx MIT-or-Apache совместимы с проприетарной поставкой при использовании как библиотек — финальное заключение за юридическим треком |
| R-10 | Устаревшая документация (README «scaffold only», Dashboard:46, omp.project.json) вводит исполнителей в заблуждение при миграции | Low | Follow-up F-2 (§10.4): обновить метаданные отдельным коммитом до старта Rust-этапов |

## 8. План реализации (предложение; каждый этап — только после явного разрешения владельца)

Этапы намеренно атомарны; результат каждого — верифицируемый артефакт + отчёт.
Нумерация R* не пересекается с фазами Roadmap.

- **Phase R0 — Toolchain & CI spike.** `rust-toolchain.toml` (версия ≥ MSRV решения),
  `core/rust/` cargo workspace с hello-world крейтом, CI-джоб `rust` (fmt/clippy/test,
  кэш target/), проверка architecture-checks (должны пройти без правок — `core` в
  allowlist). Вход: разрешение владельца + ADR-проект P-1. Выход: зелёный CI, документ
  «Rust stack» (toolchain, edition, MSRV, лицензионная позиция).
- **Phase R1 — UniFFI bindings spike (Android-first).** Минимальный FFI-контракт
  (напр. `validate_manifest(json) -> Result` поверх serde-валидации ModuleManifest из
  существующей схемы, с явной проверкой pattern/enum-ограничений (serde их не
  гарантирует — см. R2)); generated UniFFI bindings; **hand-written TurboModule-обёртка**
  в `apps/mobile`; device smoke на S21 (тот же протокол, что RN-план Task 3: Metro +
  adb reverse + logcat). Вход: R0 + ADR-проект P-2 + scaffold `apps/mobile` (RN
  Phase 2, Task 0–1 — без рабочего проекта TurboModule-обёртка и device smoke
  невозможны). Выход: зафиксированные грабли JNI
  (AttachCurrentThread и пр.) в ADR; решение GO/NO-GO для R2.
- **Phase R2 — Contracts в Rust.** `omp-contracts`: serde-модели EventEnvelope и
  ModuleManifest из тех же JSON Schema; кросс-языковые contract-тесты (fixture-набор →
  ajv и serde дают одинаковый вердикт); явная валидация формат-ограничений схемы на
  Rust-стороне (serde не гарантирует format/pattern/enum — crate-валидатор либо
  ручные проверки, выбор в ADR); import-guard на `core/rust/`. Вход: R1 GO + ADR-проекты P-1/P-2. Выход: R-3 закрыт
  тестами.
- **Phase R3 — Мосты событий и диагностики.** Rust → TS: emission envelopes через
  FFI-колбэк в существующий `@omp/event-bus` (семантика TS-стороны не меняется);
  tracing → `@omp/diagnostics` Logger. Вход: ADR-проект P-3 (гарантии доставки
  Q-1) + пройденный smoke-тест ajv на Hermes из PR #19 — явное условие входа R3
  (precompile-fallback принимается, только если повторный тест прошёл); если оба
  не прошли, R3 не стартует: TS EventBus не загрузится на Hermes (runtime-import
  ajv-валидатора, event-bus.ts:1 — Rust-валидация его не снимает). Выход:
  интеграционный тест «Rust emit → TS EventBus delivers».
- **Phase R4+ — Первая бизнес-функция.** Конкретная функция выбирается владельцем
  (кандидаты, связанные с уже принятыми ADR: TorrServer-клиент за гейтами ADR-024 из
  hybrid-аудита; user-data sync по ADR-017; discovery mDNS по ADR-018 — каждый со своим
  ADR и own acceptance). До R4 Rust Core не несёт продакшн-логики.

Запреты на весь план: не трогать TV/desktop-контур; не вводить WASM; не менять
существующие контракты/конфиги без ADR; не добавлять зависимости без обоснования в
ADR-проекте этапа.

## 9. Критерии приёмки (аудита и будущих этапов)

Критерии приёмки **этого аудита** (Phase 1):

- A-1. Документ покрывает все 9 разделов ТЗ §4.3 (текущая архитектура §1; существующие
  модули §2; зависимости §3; контракты §4; карта миграции §5; целевая архитектура §6;
  риски §7; план §8; критерии §9) + отчётный список (§10).
- A-2. Все факты о репозитории подкреплены path:line или shell-верификацией; факты о
  внешних библиотеках — датой и источником верификации.
- A-3. Ни одного unilateral архитектурного решения: все предложения оформлены как
  ADR-проекты/Q-вопросы владельца.
- A-4. Исходный код/конфиги не изменены (единственный файл — этот аудит);
  `node tools/ci/architecture-checks.mjs` — pass; UTF-8 без BOM, LF сохранены.
- A-5. Расхождения ТЗ vs репозиторий зафиксированы (§10.1) и не «заглажены» молча.

Критерии приёмки будущих этапов R0–R4 — в §8 (выходы этапов) и будут детализированы в
соответствующих планах/ADR перед исполнением.

## 10. Отчётный список

### 10.1 Проблемы и расхождения (ТЗ vs репозиторий; репозиторий vs документация)

- **D-1.** ТЗ: путь `knowledge/README_FIRST.md`; факт: `docs/knowledge/README_FIRST.md`.
- **D-2.** Dashboard:46 «Phase 2 и далее: не начаты» противоречит Roadmap:23–27
  (Phase 2 — Client выполнен, `feat/client-app-shell`, 2026-12-10) и коду `apps/client`.
- **D-3.** README пяти пакетов + `omp.project.json` заявляют «scaffold only /
  not-implemented» при реальном коде Phase 1/2.
- **D-4.** `@omp/module-contracts` находится в `core/contracts/`, а не в `contracts/` —
  ТЗ это не оговаривает; при чтении ТЗ как карты каталогов легко ошибиться.
- **D-5.** `apps/client` не потребляет core/contracts-пакеты — «ядро» пока ни с чем не
  связано в рантайме; это упрощает миграцию (нет сломанных импорт-путей), но означает,
  что integration-ценность ядра пока доказана только тестами `tests/integration`.
- **D-6.** ADR-012..014 намеренно отсутствуют (Decision Log:21); ADR-024 не существует —
  только проект в hybrid-аудите. License-трек: решение владельца меняет направление, но не снимает гейты ADR-015 D3 (юрзаключение GPL-3.0 + отдельный ADR-024) — они остаются открытыми (hybrid-аудит §1 D-A).
- **D-7.** ТЗ само не оформлено как спецификация в репозитории (grep: совпадений нет) —
  follow-up F-4.

### 10.2 Открытые вопросы владельца (решения не принимаются аудитом)

- **Q-1.** Гарантии доставки событий между Rust-ядром и TS EventBus (порядок,
  backpressure, async-колбэки) — нужен ADR-проект P-3 перед Phase R3.
- **Q-2.** Расположение bindings: внутри `core/rust/` (рекомендация аудита, ноль правок
  CI) vs top-level `packages/` (требует правки ALLOWED_TOP_DIRS + ADR).
- **Q-3.** Версия Rust toolchain / MSRV (фиксируется в ADR «Rust stack»; ориентир:
  ≥ 1.94 при использовании SQLx).
- **Q-4.** Первая бизнес-функция для Phase R4+ (кандидаты §8 R4+; за каждым — свой ADR).

### 10.3 ADR-проекты (только proposals; не создавать без разрешения владельца)

- **P-1. ADR «Rust stack»**: toolchain, edition, MSRV, cargo workspace layout
  (`core/rust/crates/*`), UniFFI (версия, UDL vs proc-macros, sync-first FFI), CI-джоб
  `rust`, лицензионная позиция (MPL-2.0 UniFFI / MIT tokio / MIT-or-Apache SQLx).
- **P-2. ADR «Mobile FFI-контур»**: TurboModule-обёртка над UniFFI bindings
  (hand-written), JNI-ограничения (JNA ≥5.12.0, kotlinx-coroutines ≥1.6.4,
  AttachCurrentThread), iOS staticlib-путь, Android-first верификация.
- **P-3. ADR «Cross-language event delivery»**: семантика Rust→TS эмиссии envelopes
  поверх существующего `@omp/event-bus`; гарантии доставки; диагностика через Logger-мост.

### 10.4 Follow-up (вне Phase 1, по отдельному разрешению)

- **F-1.** Зафиксировать ТЗ «Переход на Rust Core» как спецификацию
  `docs/superpowers/specs/2026-12-11-tz-rust-core.md` (статус: owner-confirmed), чтобы
  аудит ссылался на репозиторный документ, а не на чат.
- **F-2.** Обновить устаревшие метаданные (D-2, D-3): Dashboard, README пяти пакетов,
  `omp.project.json` — отдельным коммитом `docs:` до старта R0.
- **F-3.** После approval P-1..P-3 — plans по этапам R0–R4 в
  `docs/superpowers/plans/` (шаблон: как mobile-rn-phase2).
- **F-4.** Проверить на Phase 2, что план RN-миграции (PR #19) и Rust-план не
  конфликтуют в точке `apps/mobile` (Task 3 ajv-smoke ↔ R2 serde-валидация).

### 10.5 Необходимые зависимости (сводно; добавление только после разрешения)

- Rust toolchain (stable ≥ MSRV из P-1), cargo.
- UniFFI 0.33.0 (MPL-2.0); serde/serde_json (MIT/Apache-2.0 — стандартная практика,
  версия фиксируется в P-1).
- Android: JNA ≥ 5.12.0, kotlinx-coroutines ≥ 1.6.4 (требования UniFFI Kotlin).
- Опционально позже: tokio 1.54.1 (MIT, MSRV 1.85), SQLx 0.9.1 (MIT-or-Apache-2.0,
  MSRV 1.94) — только если появится потребитель (ADR-023 storage / async-FFI).
- CI: rust toolchain setup + кэш `target/` в отдельном job (не трогать существующие
  job'ы до утверждения P-1).

Источники внешней верификации (2026-12-11): crates.io API (uniFFI, tokio, sqlx —
версии, лицензии, MSRV), документация UniFFI (Kotlin JNA/coroutines/AttachCurrentThread,
Swift staticlib), Cargo.toml uniffi_core 0.33.0 (feature `tokio` — опциональная per-function
  надстройка), docs/manual/src/futures.md v0.33.0 (async через foreign futures,
  Rust event loop не требуется).

---

**Итог Phase 1:** аудит готов; код и конфигурация не изменялись (кроме этого файла).
Согласно ТЗ — остановка и ожидание решения владельца о Phase 2 (реализация R0+ только
после явного разрешения и ADR-проектов P-1..P-3).