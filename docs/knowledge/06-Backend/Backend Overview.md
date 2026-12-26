---
type: architecture
status: proposed
tags: [backend]
---

# Backend Overview

Домены: Account/Auth (email-MVP реализован 2026-12-21 —
[[06-Backend/Accounts Billing and Entitlements|Accounts, Billing and Entitlements]], ADR-005), Billing, Subscriptions/Entitlements, Gateway, Provisioning, Service Adapters, DHT coordination, Administration/Audit.

Технологии-ориентиры: серверная часть — Rust (решение владельца
2026-12-25, заменяет прежний ориентир «Go»); REST + WebSocket, Redis, Docker.
База данных — pgrust (https://github.com/malisper/pgrust; drop-in
Postgres-18-совместимая БД на Rust, docker-образ `malisper/pgrust`) —
решение владельца 2026-12-25, заменяет ориентир «PostgreSQL».

Серверная часть разворачивается в Docker (включая образ pgrust) и
проектируется с возможностью переноса на реальный сервер (решение
владельца 2026-12-25): `infrastructure/docker/docker-compose.yml` +
`backend/Dockerfile` — ADR-034. Стек деплоя (сервисы, сети, .env,
bootstrap, ZimaOS) — [[06-Backend/Deployment Stack|Deployment Stack]].

omp-billing — standalone Rust-сервис (ADR-037): реестр парсеров Ulov/Jackett
+ health-статусы + скелет платёжных таблиц `billing_*` (без кода платежей —
гейт ADR-009): [[06-Backend/OMP Billing Service|OMP Billing Service]];
парсеры — [[07-Integrations/Parsers Ulov and Jackett|Parsers Ulov and Jackett]].

На старте — модульный монолит с доменными границами. Выделять отдельные сервисы при доказанной необходимости масштабирования, отказоустойчивости или независимых релизов.

pgrust — долговременное хранилище (приложение и сервер); Redis — кэш/координация по заданным правилам. Tenant isolation должна быть проверяема тестами.

Физическая модель shared-инфраструктуры выбрана - ADR-007 (гибридная модель C: stateless-сервисы в общем пуле, stateful - выделенно на tenant).

LAN-discovery TorrServer для self-hosted бэкенда: opt-in mDNS-мост и
контракт `GET /v1/torrserver/instances` - [[06-Backend/TorrServer LAN Discovery|TorrServer LAN Discovery]] (ADR-033).
