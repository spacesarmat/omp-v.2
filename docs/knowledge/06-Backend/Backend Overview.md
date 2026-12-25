---
type: architecture
status: proposed
tags: [backend]
---

# Backend Overview

Домены: Account/Auth (email-MVP реализован 2026-12-21 —
[[06-Backend/Accounts Billing and Entitlements|Accounts, Billing and Entitlements]], ADR-005), Billing, Subscriptions/Entitlements, Gateway, Provisioning, Service Adapters, DHT coordination, Administration/Audit.

Технологии-ориентиры: Go, REST + WebSocket, PostgreSQL, Redis, Docker.

На старте — модульный монолит с доменными границами. Выделять отдельные сервисы при доказанной необходимости масштабирования, отказоустойчивости или независимых релизов.

PostgreSQL — долговременное хранилище; Redis — кэш/координация по заданным правилам. Tenant isolation должна быть проверяема тестами.

Физическая модель shared-инфраструктуры выбрана - ADR-007 (гибридная модель C: stateless-сервисы в общем пуле, stateful - выделенно на tenant).

LAN-discovery TorrServer для self-hosted бэкенда: opt-in mDNS-мост и
контракт `GET /v1/torrserver/instances` - [[06-Backend/TorrServer LAN Discovery|TorrServer LAN Discovery]] (ADR-033).
