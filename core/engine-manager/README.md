# Engine Manager

Модели TOR-005: re-export типов контракта `@omp/torrent-engine-contracts`, производная `EngineHealth` из `EngineStatus` (R21) и валидация `engineId` (зеркало Rust `is_engine_id`).

Статус: задачи 11-12 реализованы — `EngineManager` (выбор/fallback движков по политике TOR-005) и событийный мост `createEventBridge` (polling → `EventEnvelope`); публичный API — `src/index.ts`; тесты — vitest (`pnpm --filter @omp/engine-manager test`).
