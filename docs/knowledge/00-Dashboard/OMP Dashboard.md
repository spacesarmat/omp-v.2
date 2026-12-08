---
type: dashboard
id: OMP-DASHBOARD
status: active
tags: [omp, dashboard]
---

# OMP v.2 — Dashboard

## Навигация
- [[01-Project/Project Overview|Проект]]
- [[02-Architecture/Architecture Overview|Архитектура]]
- [[02-Architecture/Modularity Principles|Модульность]]
- [[03-Core/Core Overview|Core]]
- [[04-Modules/Module Catalog|Каталог модулей]]
- [[05-Platforms/Platform Strategy|Платформы]]
- [[06-Backend/Backend Overview|Backend]]
- [[07-Integrations/Integration Overview|Интеграции]]
- [[08-Security/Security Principles|Безопасность]]
- [[09-API/API Strategy|API]]
- [[10-UX/UI Principles|UI/UX]]
- [[11-ADR/Decision Log|Архитектурные решения]]
- [[12-Development/Engineering Workflow|Рабочий процесс]]
- [[13-AI-Agents/Agent Operating Rules|AI-агенты]]
- [[14-Roadmap/Roadmap|Roadmap]]
- [[15-Research/Research Index|Исследования]]

## Технологические ориентиры
- Клиент: TypeScript + Preact + Vite.
- Desktop: Tauri 2.
- Android: Native Host + Kotlin bridge; 2160player рассматривается для нативного playback.
- iOS: Native Host + Swift bridge; AVFoundation.
- TV: Samsung Tizen 4+ и LG webOS 4+.
- Backend: Go; REST + WebSocket; PostgreSQL; Redis; Docker; GitHub Actions.

## Утверждённые принципы
- Vault находится в `docs/knowledge/`.
- OMP — расширяемая модульная платформа.
- TorrServer Local и Cloud разделены.
- Cloud TorrServer полностью требует активную подписку, включая metadata и listing.
- Email и Telegram планируются как связанные способы входа в одну учётную запись.
- Русский и английский — основные языки; English fallback.

## Статус фаз
- Phase 0 — Foundation: выполнено (структура репозитория, утверждённые ADR, CI architecture checks).
- Phase 1 — Core: выполнено (PR #5, merge 2026-12-08): contracts, diagnostics, module-manager, event-bus, integration tests; ревью CodeRabbit пройдено.
- Phase 2 и далее: не начаты. Подробности: [[14-Roadmap/Roadmap]].

## Открытые вопросы
- Shared infrastructure: A — single instance, B — shared pool, C — hybrid. Решение не принято.
- Детальная модель plugin sandbox и подписи.
- Deployment topology backend.
- Юридическая и техническая модель платежей YooMoney/crypto.
- Ограничения динамических расширений на TV и mobile платформах.

Статусы: `idea` → `research` → `proposed` → `approved` → `designed` → `in-progress` → `testing` → `released` → `deprecated` / `archived`.
