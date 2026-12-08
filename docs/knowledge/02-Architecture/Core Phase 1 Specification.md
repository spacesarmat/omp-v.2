---
type: technical-spec
id: SPEC-CORE-P1
status: approved
version: 0.1
owner: spacesarmat (repository owner)
platforms: [windows, macos, android-phone, android-tv, ios, tizen-4-plus, webos-4-plus]
tags: [specification, core]
---

# Core Phase 1 Specification

## Purpose
Реализовать фундамент модульной системы OMP v.2 (Phase 1 Core): контракты модулей, Module Manager с lifecycle и dependency resolution, Event Bus и Diagnostics — по D1–D4 и ADR-011.

## Background
Каркас (`starter-scaffold`) содержит структуру каталогов, правила и примеры контрактов. Реализации нет. `03-Core/Module Manager Specification.md` задаёт обязанности и состояния; `examples/*.example.json` — неутверждённые примеры формата (по spec формат требует отдельного ADR — см. ADR-011 и раздел Contracts).

## Scope
Пакеты (pnpm workspaces, ADR-011):
1. `contracts/events` → `@omp/event-contracts` — JSON Schema event envelope + генерированные TS-типы.
2. `core/contracts` → `@omp/module-contracts` — JSON Schema module manifest (v0) + lifecycle states + permissions-токены (формат) + генерированные типы.
3. `core/module-manager` → `@omp/module-manager` — registry, manifest validation, dependency resolution, lifecycle state machine, fault isolation.
4. `core/event-bus` → `@omp/event-bus` — типизированный in-memory bus с валидацией envelope и изоляцией ошибок обработчиков.
5. `core/diagnostics` → `@omp/diagnostics` — интерфейс структурированного логирования + ConsoleLogger + ErrorRecorder.

## Non-Goals
- Физическая реализация `core/composition` и `core/permissions` (типы permissions — в module-contracts; enforcement — позже).
- Загрузка и исполнение entry point сторонних плагинов (ADR-008: только официальные модули; dynamic import — ответственность app-слоя, не Core).
- Retry/delivery guarantees для событий (Phase 1: at-most-once, синхронная доставка — документируется).
- REST/OpenAPI contracts (`contracts/api`) — Phase 4 (backend).
- UI, Preact, Vite-приложения — Phase 2.
- CI job для тестов — добавляется в том же PR, когда появится код (rollout).

## User / System Flows
1. **Регистрация модуля**: app-слой передаёт manifest (object) в `ModuleManager.register(manifest)` → валидация схемы → состояние `validated`/`failed`/`incompatible`.
2. **Resolution**: `ModuleManager.resolve()` → topological sort по dependencies, проверка semver-диапазонов и apiVersion → `resolved`/`failed`/`blocked`/`incompatible`.
3. **Lifecycle**: `initialize(moduleId)` → `init()` модуля (callback из реестра) → `initialized`; `start(moduleId)` → `active`; `stop(moduleId)` → `disabled` (идемпотентно); ошибки → `failed` со структурированной ошибкой.
4. **События**: модуль публикует через `EventBus.publish(envelope)` → схема валидируется → обработчики вызываются синхронно, по одному в try/catch → ошибка обработчика изолируется и попадает в ErrorRecorder.

## Architecture
```
@omp/module-manager ──depends on──> @omp/module-contracts (schemas, types)
@omp/event-bus ───────depends on──> @omp/event-contracts (schema, types)
@omp/module-manager ──depends on──> @omp/diagnostics (логирование, ошибки)
@omp/event-bus ───────depends on──> @omp/diagnostics
```
Направление зависимостей соблюдает `02-Architecture/Dependency Rules.md`: contracts — нижний слой, manager/bus — верхние; циклы запрещены (проверяется pnpm + ESLint boundaries позже).

## Contracts and Data Models

### Module manifest (schema v0, `core/contracts/schemas/module-manifest.schema.json`)
| Поле | Тип | Обяз. | Описание |
|---|---|---|---|
| `id` | string | да | reverse-DNS, паттерн `^[a-z0-9-]+(\.[a-z0-9-]+){1,}$`, минимум 2 сегмента |
| `version` | string | да | semver |
| `apiVersion` | integer ≥ 0 | да | версия Module API, которую требует модуль |
| `displayName` | string ≤ 120 | нет | для UI |
| `description` | string ≤ 500 | нет | |
| `platforms` | array enum | да, minItems 1 | `windows, macos, android-phone, android-tv, ios, tizen-4-plus, webos-4-plus, web` |
| `dependencies` | array of `{id, version}` | нет | `version` — semver range |
| `capabilities` | array of string | нет | permission-токены (формат по ADR-008; enum — open question) |
| `entryPoint` | string | да | относительный путь `^\./[^/].*\.(js\|mjs)$` |
| `signature` | object `{algorithm, value}` | нет | зарезервировано (ADR-008), в Phase 1 не проверяется |

`additionalProperties: false` — неизвестные поля делают манифест невалидным.

### Lifecycle states and transitions
States: `discovered, validated, resolved, initialized, active, disabled, failed, incompatible, blocked`.
```
discovered → validated | failed | incompatible
validated  → resolved | blocked | failed
resolved   → initialized | failed
initialized→ active | disabled | failed
active     → disabled | failed
disabled   → initialized | failed   (restart через повторную инициализацию)
failed     — терминально в рамках сессии (повторная регистрация = новый цикл)
```
Каждый переход логируется через diagnostics; недопустимый переход → структурированная ошибка (не исключение в обработчике вызывающего кода).

### Event envelope (schema v0, `contracts/events/schemas/event-envelope.schema.json`)
| Поле | Тип | Обяз. |
|---|---|---|
| `type` | string, reverse-DNS паттерн | да |
| `schemaVersion` | integer (сейчас 1) | да |
| `source` | string (id модуля-отправителя) | да |
| `timestamp` | string, date-time (UTC) | да |
| `id` | string (UUID) | нет (для дедупликации в будущем) |
| `payload` | object (по умолчанию `{}`) | нет |
| `correlationId` | string | нет |

### Diagnostics
```ts
interface Logger {
  debug(scope: string, message: string, context?: Record<string, unknown>): void;
  info(scope: string, message: string, context?: Record<string, unknown>): void;
  warn(scope: string, message: string, context?: Record<string, unknown>): void;
  error(scope: string, message: string, error?: OmpError, context?: Record<string, unknown>): void;
}
interface OmpError { code: string; message: string; moduleId?: string; details?: Record<string, unknown>; }
```
Правила: без секретов, токенов и пользовательских медиаданных в context (§18 security rules).

### Timeout-политика (НФТ Module Manager spec)
`ModuleManager` принимает конфигурацию таймаутов на фазу (`initializeMs`, `startMs`, `stopMs`, default 5000 мс). Превышение → `failed` c ошибкой `TIMEOUT`. Реализация: app-слой передаёт abort-signal; Core не использует Node-only таймеры там, где это возможно (совместимость с web-платформами).

## Dependencies
Runtime: `ajv`, `ajv-formats`, `semver`.
Dev: `typescript` (strict), `vitest`, `eslint`, `typescript-eslint`, `json-schema-to-typescript`, `@types/node`, `pnpm` (через corepack).
Версии фиксируются в `pnpm-lock.yaml`; новые пакеты — только мейнстрим (ADR-011).

## Security and Privacy
- Валидация всех манифестов и событий на границе (ajv, `additionalProperties: false`).
- Core не исполняет код плагинов (ADR-008); entry point loading — app-слой.
- Логи: без секретов и PII; ErrorRecorder хранит структурированные ошибки с ограниченными context.
- Зависимости: `pnpm audit` в контролируемом процессе обновлений (§17).

## Platform Constraints
- Рантайм-код `core/*` и `contracts/*`: без `node:*` API и без DOM — чистый TS (Tizen/webOS web-app, iOS/Android web-view).
- Target: ES2022, ESM. Тесты запускаются в Node (vitest) — это dev-окружение, не ограничение рантайма.

## Failure Modes
| Сбой | Поведение |
|---|---|
| Невалидный манифест | `failed` + структурированная ошибка с path валидации |
| Цикл зависимостей | `failed` для всех участников цикла + список цикла в ошибке |
| Несовместимая версия dep | `failed`/`blocked` + ошибка с id и range |
| apiVersion не поддерживается | `incompatible` |
| Платформа не в списке модуля | `incompatible` при регистрации |
| Обработчик события упал | ошибка изолирована, остальные обработчики выполняются, запись в ErrorRecorder |
| Timeout фазы lifecycle | `failed` + `TIMEOUT` |
| Двойной stop | идемпотентно (no-op, log debug) |

## Testing Strategy
- Unit-тесты (vitest) в каждом пакете: схемы (валидные/битые фикстуры), state machine (все переходы + недопустимые), resolution (циклы, диапазоны), bus (изоляция, валидация), diagnostics (формат).
- Contract-тесты: каждый пример из `examples/*.example.json` должен валидироваться schema v0 (после обновления примеров под схему — в том же PR).
- Интеграционный smoke: register → resolve → initialize → start → publish → stop на 2–3 фиктивных модулях.
- CI: job `test` (pnpm install --frozen-lockfile, lint, test) — добавляется в PR с кодом.

## Acceptance Criteria
1. `pnpm install && pnpm -r build && pnpm -r test` зелёные локально и в CI.
2. Schema v0 валидирует обновлённые `examples/*.example.json`.
3. State machine покрывает все переходы из раздела Contracts; недопустимые переходы возвращают structured error.
4. Цикл зависимостей детектируется и сообщается со списком участников.
5. Падение обработчика события не влияет на другие обработчики.
6. Нет `node:*`/DOM-импортов в рантайм-коде core/contracts (проверяется ESLint no-restricted-imports).
7. Документация обновлена: Decision Log (ADR-011 approved), Module Catalog statuses при появлении модулей.

## Rollout and Migration
1. Ветка `feat/core-phase1` от `main`.
2. Порядок: contracts-пакеты → module-manager → event-bus → diagnostics → тесты → CI job → PR.
3. Примеры `examples/*.json` обновляются под схему v0 в том же PR (с пометкой в commit message).
4. После merge: Decision Log, Dashboard, Roadmap (отметить Phase 1 пункты).

## Open Questions
1. Точный набор стартовых permission-токенов (`capabilities` enum) — предложить при реализации module-contracts, утвердить отдельно.
2. Доставка событий с retry/persistence — за пределами Phase 1; когда проектировать?
3. `apiVersion` — семантика: host declares supported set; как версионировать breaking changes Module API (migration plan)?

## Related ADRs
- ADR-011 (Core Implementation Stack) — layout, PM, контракты, тулинг
- ADR-002 (Modular Platform), ADR-008 (Plugin Policy)
- `03-Core/Module Manager Specification.md`, `02-Architecture/Dependency Rules.md`
