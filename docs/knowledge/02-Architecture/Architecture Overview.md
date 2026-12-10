---
type: architecture
status: proposed
tags: [architecture]
---

# Architecture Overview

## Логические подсистемы
1. **OMP Client** — UI, Core, модули, платформенные адаптеры.
2. **OMP Services** — TorrServer, Jackett, jacred, DHT и интеграционные адаптеры.
3. **OMP Account & Billing** — аккаунты, аутентификация, подписки, entitlement, платежи.

## Технологические ориентиры
- Клиент (TV/desktop): TypeScript, Preact, Vite.
- Windows/macOS: Tauri 2.
- Android Phone: React Native (ADR-022).
- Android TV: Native Host + Kotlin bridge (ADR-022 не затрагивает).
- iOS: React Native (ADR-022).
- Tizen/webOS: Web App.
- Backend: Go, REST + WebSocket, PostgreSQL, Redis, Docker.

## Архитектурный стиль
Клиент — модульный монолит. Backend на старте — модульный монолит Go с доменными границами. Не переходить к микросервисам автоматически. Межмодульное взаимодействие — через публичные contracts и события. Платформенные функции — через adapters.

## Целевая схема
`apps/`, `core/`, `modules/`, `platform/`, `plugins/`, `backend/`, `tests/`, `docs/`, `infrastructure/`.
Это логическая схема, не требование немедленно создать все каталоги.
