---
type: adr
id: ADR-010
status: approved
date: 2026-12-08
decision_owner: spacesarmat (repository owner)
tags: [adr, backend, infrastructure]
---

# ADR-010: Backend Deployment Topology

## Status
Approved. Закрывает открытый вопрос «Backend deployment topology» из Decision Log.

## Context
Backend — модульный монолит Go (REST + WebSocket, PostgreSQL, Redis, Docker). Микросервисы и managed-облако на старте — оверинжиниринг при малом числе пользователей, но переезд «на rewrite» недопустим при росте. Физическая модель shared-инфраструктуры выбрана в ADR-007 (гибрид).

## Decision Drivers
- Минимальная стоимость и операционная сложность на старте.
- Отсутствие переписывания при переезде в облако.
- Требование Security Principles: backups и проверяемое восстановление.

## Considered Options
- **1 — Один сервер, Docker Compose** (backend + PostgreSQL + Redis + сервисы).
- **2 — Managed-облако с самого начала** (k8s/managed БД).
- **3 — Гибрид**: старт на Compose, но конфигурации/миграции/observability сразу «cloud-ready».

## Decision
Вариант **3 — гибрид**:
- Старт: **один сервер, Docker Compose** — backend, PostgreSQL, Redis, OMP Services в режимах размещения по ADR-007 (общий пул / выделенные).
- **Cloud-ready дисциплина с первого дня**: 12-factor конфигурация (env, без host-specific путей), миграции как код, health-checks, метрики и структурированные логи, stateless-приложение (состояние — только в PostgreSQL/Redis/объекчном хранилище).
- Бэкапы PostgreSQL/Redis + **проверяемое восстановление** (регулярные учения, задокументированная процедура).
- k8s / managed-БД / вынос сервисов — только при доказанной необходимости масштабирования, отказоустойчивости или независимых релизов (Backend Overview).

## Consequences
- Дешёвый старт и простая отладка.
- Переезд в облако = re-platforming конфигов и инфраструктуры, не переписывания кода.
- Один сервер = единая точка отказа на старте; компенсируется бэкапами и быстрым восстановлением (принято владельцем).

## Security and Platform Impact
- Внутренние API не открывать в интернет; наружу — только gateway с TLS (Security Principles).
- Secrets — через env/secret-storage, не в образах и не в репозитории.
- Регион размещения сервера фиксируется после определения юрисдикции/рынка (см. Preconditions ADR-009) — data residency может повлиять.

## Implementation / Migration
- Phase 0: минимальные CI architecture checks (отдельная работа).
- Phase 4: Compose-стек в `infrastructure/docker/`, health-checks, бэкапы, документ по восстановлению.
- Пересмотр ADR — при переходе к нескольким серверам или managed-сервисам.

## Related Documents
- `06-Backend/Backend Overview.md`
- `infrastructure/docker/README.md`, `infrastructure/ci/README.md`
- ADR-007 (Shared Infrastructure Topology), ADR-002 (Modular Platform)
