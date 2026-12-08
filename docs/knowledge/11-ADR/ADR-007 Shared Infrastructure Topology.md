---
type: adr
id: ADR-007
status: approved
date: 2026-12-08
decision_owner: spacesarmat (repository owner)
tags: [adr, backend, infrastructure]
---

# ADR-007: Shared Infrastructure Topology

## Status
Approved. Закрывает открытый вопрос «Shared infrastructure A/B/C» из `06-Backend/Shared Infrastructure Open Decision.md`.

## Context
OMP Services (TorrServer, Jackett, jacred, DHT) и backend обслуживают нескольких tenants. Физическая модель размещения экземпляров сервисов не была выбрана. Критерии оценки: стоимость, изоляция, производительность, очереди, масштабирование, отказоустойчивость, квоты, fair scheduling, региональность, egress и observability.

## Decision Drivers
- Стоимость эксплуатации на старте (мало пользователей).
- Изоляция tenants: stateful-нагрузки нельзя честно шарить без деградации.
- Egress и квоты: тяжёлые сервисы (TorrServer Cloud, DHT) требуют per-tenant учёта.
- Соответствие ADR-002 (модульный монолит, без микросервисов без необходимости).

## Considered Options
- **A — один экземпляр каждого сервиса**: максимум экономии, нулевая изоляция.
- **B — общий пул экземпляров**: горизонтальное масштабирование, tenants делят пул через очереди и квоты; stateful-нагрузки деградируются.
- **C — гибрид**: stateless-сервисы в общем пуле, stateful/тяжёлые — выделенное размещение на tenant.

## Decision
Модель **C — гибрид**:
- **Общий пул** (stateless): Jackett, jacred, gateway/API-адаптеры. Масштабируются горизонтально, с quotas и fair scheduling на tenant.
- **Выделенное размещение** (stateful/тяжёлые): TorrServer Cloud, DHT coordination. Экземпляр (или группа размещения) привязан к tenant; egress и диски учитываются per-tenant.
- Изоляция данных: PostgreSQL RLS и Redis namespace isolation (см. `08-Security/Security Principles.md`).
- На старте оба режима реализуются в одном кластере; режим размещения — атрибут конфигурации сервиса, а не отдельная инфраструктура.

## Consequences
- Опериционная сложность выше, чем у варианта B: два режима размещения, per-tenant quotas и метрики.
- Честная изоляция stateful-нагрузок; масштабирование stateless-пула независимо.
- Tenant isolation должна быть проверяема тестами (требование `06-Backend/Backend Overview.md`).

## Security and Platform Impact
- Egress controls: внутренние API не открывать в интернет; per-tenant лимиты egress для TorrServer Cloud и DHT.
- квоты и fair scheduling обязательны для общего пула, иначе один tenant вытесняет остальные.
- Observability: метрики и логи с разрезом по tenant с первого дня.

## Implementation / Migration
- Phase 4 (Backend): deployment на одном сервере (ADR-010), режимы размещения — конфигурация сервисов.
- Переход к микросервисам/отдельным кластерам — только при доказанной необходимости (ADR-002, Backend Overview).

## Related Documents
- `06-Backend/Shared Infrastructure Open Decision.md`
- `06-Backend/Backend Overview.md`
- `08-Security/Security Principles.md`
- ADR-002 (Modular Platform), ADR-003 (TorrServer Local and Cloud), ADR-010 (Backend Deployment)
