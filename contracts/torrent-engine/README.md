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