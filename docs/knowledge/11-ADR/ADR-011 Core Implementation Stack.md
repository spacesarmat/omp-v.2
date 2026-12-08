---
type: adr
id: ADR-011
status: approved
date: 2026-12-08
decision_owner: spacesarmat (repository owner)
tags: [adr, core, tooling]
---

# ADR-011: Core Implementation Stack (Phase 1)

## Status
Approved. Подтверждено владельцем 2026-12-08. Decisions D1–D4 приняты владельцем в обсуждении 2026-12-08.

## Context
Phase 1 (Core) — первый реальный код проекта. Нужны: layout репозитория и package manager, source of truth для контрактов, инструменты тестов/линта. Ограничения: ADR-002 (модульная платформа,contracts-first), ADR-008 (manifest/permissions/signature — формат сразу), клиентский стек TypeScript (omp.project.json), backend Go в Phase 4 (события пойдут через WebSocket — контракты должны быть переиспользуемы между языками).

## Decision Drivers
- Контракты переиспользуются TypeScript-клиентом и Go-backend'ом без ручной симметрии.
- Строгая изоляция зависимостей между пакетами (модульность как в архитектуре).
- Минимальное трение для соло-разработки с AI-агентом.
- Соответствие §17 security rules: закреплённые версии и lockfiles.

## Considered Options
- **Layout/PM**: pnpm workspaces (строгая изоляция) / npm workspaces (плоские node_modules, риск неразрешённых неявно зависимостей) / один пакет (противоречит модульности).
- **Контракты**: JSON Schema + ajv + codegen TS-типов / zod (TS-only).
- **Тесты/линт**: vitest + ESLint / vitest + Biome / node:test + tsc.

## Decision
1. **pnpm workspaces** (D1). Каждый каталог каркаса `contracts/*` и `core/*` становится отдельным пакетом `@omp/*`. Root `package.json` + `pnpm-workspace.yaml`. Lockfile (`pnpm-lock.yaml`) коммитится.
2. **JSON Schema (draft 2020-12) как source of truth контрактов** (D2): схемы манифеста модуля и event envelope живут в пакетах контрактов; рантайм-валидация — ajv (+ ajv-formats); TS-типы генерируются (json-schema-to-typescript) и не коммитятся (генерация — prebuild/prepare шаг). Те же схемы переиспользуются Go-backend'ом в Phase 4.
3. **vitest + ESLint (typescript-eslint) + TypeScript strict** (D3). Тесты — рядом с пакетами (`*.test.ts`), запуск `pnpm -r test`.
4. **Порядок инкремента** (D4): `@omp/module-contracts` → `@omp/module-manager` → `@omp/event-bus` → `@omp/diagnostics`. `core/composition` и `core/permissions` в Phase 1 не реализуются физически (типы permissions — в `@omp/module-contracts`); каталоги-заготовки остаются как есть.
5. **Среда исполнения Core**: рантайм-код пакетов `core/*` и `contracts/*` не использует Node-only API (`node:*`) и DOM — только чистый TypeScript (требование TV/web-платформ; загрузка entry point — ответственность app-слоя, не Core).

## Consequences
- Честная изоляция пакетов; случайные межпакетные импорты падают на уровне PM.
- Контракты language-agnostic; ценой — шаг codegen и gitignore для сгенерированных типов.
- ESLint — больше конфигурации, чем Biome, но стандарт экосистемы (выбор владельца).
- Новые dev-зависимости: typescript, ajv, ajv-formats, json-schema-to-typescript, vitest, eslint, typescript-eslint, semver, @types/node. Все версии фиксируются в lockfile.

## Security and Platform Impact
- Зависимости — только мейнстрим-пакеты; проверка уязвимостей через `pnpm audit` (контролируемый процесс обновлений — §17).
- Сгенерированные типы не содержат рантайм-кода; схемы валидируют данные на границах доверия (манифесты, события).
- Core не исполняет сторонний код в Phase 1 (ADR-008): entry point загружается только для официальных модулей.

## Implementation / Migration
- Детали — в `02-Architecture/Core Phase 1 Specification.md` (SPEC-CORE-P1).
- Реализация — на ветке `feat/core-phase1`, через PR (CodeRabbit — по правилу проекта).
- CI: после появления кода расширить `.github/workflows/ci.yml` job'ом install+lint+test.

## Related Documents
- SPEC-CORE-P1 (Core Phase 1 Specification)
- ADR-002 (Modular Platform), ADR-008 (Plugin Policy)
- `03-Core/Module Manager Specification.md`, `03-Core/Core Overview.md`
- `02-Architecture/Dependency Rules.md`
