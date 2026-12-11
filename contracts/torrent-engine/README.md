# Torrent Engine Contracts

Контракт внутреннего Rust-движка (`TorrentEngine`, D-B — ADR-015 D3 / ADR-024,
план `docs/superpowers/plans/2026-12-11-rust-engine-plan.md`, Фаза 1).

- Source of truth: `schemas/torrent-engine.schema.json` (JSON Schema 2020-12,
  root-registry: модели в `$defs`, root-свойства ссылаются на все — паттерн
  codegen json-schema-to-typescript 15.x).
- Кодогенерация: `pnpm codegen` → `src/generated/` (типы + schema-модуль;
  tsc не копирует `.d.ts`/`.json` в dist).
- Runtime-валидация: ajv 2020 + ajv-formats, strict; plain-object guard.
- `fixtures/` — общие fixture-наборы для кросс-языковых contract-тестов
  (TS/ajv здесь, Rust/serde подключается в Фазе 2 плана — ADR-025).
- Формат моделей: camelCase (TS-сторона); serde маппинг snake_case ↔ camelCase
  фиксируется в Фазе 2.

## Engine Manager (TOR-005)

На уровне контрактов заложен выбор движка (гибрид-аудит §6.3, план Фаза 1):
`EngineManagerConfig` (preferredEngine / fallbackEngine / fallbackPolicy:
`prefer-network` | `prefer-local` | `network-only` | `local-only`),
`EngineCapabilities` (capabilities-матрица: kind + булевы флаги +
maxConcurrentTorrents), `EngineHealth` (engineId + status + message),
`EngineId` (паттерн `^[a-z0-9]+(-[a-z0-9]+)*$`), `EngineKind`
(`network-torrserver` | `rust-local`). Реализация выбора/fallback — этапы 3–4
плана (резервная ветка D-B); контракт проектируется сразу, чтобы не ломать его позже.

## Правила контракта (contracts/README.md)

- **Владелец:** spacesarmat (repository owner); трек — OMP core.
- **Назначение:** данные контракта `TorrentEngine` (задачи, статусы, события,
  ошибки, Engine Manager). Не содержит внутренних моделей БД.
- **Версия:** версия пакета (semver); ломающие изменения схемы = major.
- **Ошибки:** `EngineError` (code/retryable/message), коды — enum
  `EngineErrorCode`.
- **Гарантии синхронности:** все модели — plain JSON; валидация синхронная (ajv).
  FFI-контур sync-first (ADR-026); асинхронные операции — вне данных этого
  контракта.
- **Авторизация:** модели не содержат секретов/credentials; транспортная
  авторизация — на уровне адаптеров (ADR-015/ADR-018 security-модель).
- **Тесты совместимости:** `fixtures/` (valid/invalid) — общие для ajv-тестов
  здесь и будущих Rust/serde-тестов (Фаза 2); additive-only источник модели —
  поле `engine` (ADR-019).