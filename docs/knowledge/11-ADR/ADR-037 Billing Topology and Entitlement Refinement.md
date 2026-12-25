---
type: adr
id: ADR-037
status: approved
date: 2026-12-26
decision_owner: spacesarmat (repository owner)
tags: [adr, backend, billing]
---

# ADR-037: Billing Topology and Entitlement Refinement

## Status

Approved (решения владельца 2026-12-26). Уточняет ADR-004 (Cloud TorrServer
требует активную подписку; backend — источник истины для entitlement) в части
топологии биллинга. Не меняет ADR-009 (платежи через adapters; юр-гейты).

## Context

Биллинг-ТЗ (`docs/superpowers/specs/2026-12-25-billing-server-design.md`)
закладывает отдельный Rust-сервис `omp-billing` (ADR-025 stack) с
provider-agnostic adapter-архитектурой. Требуется зафиксировать: где живёт
источник истины entitlement-состояния, как backend проверяет подписку при
гейте Cloud TorrServer, что происходит при недоступности биллинга, и как
защищён service-to-service контур. Builder-check вопросы заданы владельцу
2026-12-25/26; ответы ниже.

## Decision Drivers

- ADR-004: backend остаётся enforcement-точкой; клиентским флагам доверять
  нельзя.
- ADR-010/034: Docker Compose single-server deployment; pgrust — общая БД.
- Fail-closed дисциплина безопасности (08-Security) для платного
  функционала.
- Single-node self-hosted: контур mTLS достаточен и не усложняет деплой
  критично (сертификаты — через volume/compose).

## Decision

1. **Source of truth entitlement (Q1-a):** `omp-billing` владеет платёжным
   состоянием и entitlement-записями (таблицы с префиксом `billing_*` в
   pgrust, schema_migrations отдельная у сервиса). Go-бэкенд не хранит
   собственного entitlement-источника; он запрашивает биллинг через
   внутренний endpoint и остаётся enforcement-точкой Cloud TorrServer
   (ADR-004 не меняется).
2. **Failure mode (Q2-c):** fail-closed с last-known кэшем. При
   недоступности `omp-billing` backend разрешает cloud-доступ только по
   закешированному последнему известному entitlement-состоянию в пределах
   TTL кэша; за пределами TTL — deny. Fresh-аккаунты без кэша при
   недоступности биллинга получают deny.
3. **Service-to-service auth (Q3-c):** mTLS между Go-бэкендом и
   `omp-billing` (сертификаты — compose volume; внутренний endpoint
   доступен только из internal network).
4. **Scope (Q4-a):** ADR-037 фиксирует только топологию и уточнение
   entitlement; выбор провайдеров и юрисдикция остаются в ADR-009 (юр-гейты
   ADR-009 Preconditions).
5. **Wiring (из builder-check, 2026-12-25):** standalone compose-сервис
   `omp-billing` без интеграции в Go-бэкенд до прохождения юр-гейтов
   ADR-009; включение — config-флагом.
6. **Addressing (из builder-check):** веб-клиент обращается к биллингу
   через тот же base URL omp-server; reverse proxy маршрутизирует
   `/v1/billing/*` в `omp-billing`. Клиентских платёжных секретов нет;
   Bearer-запросы клиентов валидируются через Go-бэкенд (builder-check
   Q1-a 2026-12-26).
7. **План-модель (из builder-check):** один тариф «OMP Cloud» (месячный и
   годовой), без trial; цены задаются в БД позже; смена monthly↔yearly =
   cancel + новый заказ без proration.

## Consequences

- Go-бэкенд получает runtime-зависимость от `omp-billing` для cloud-гейта;
  кэш last-known entitlement обязателен (контракт кэша и TTL — деталь
  реализации, builder-scope).
- Entitlement-состояние централизовано в биллинге → нет рассинхронизации
  между платежами и гейтом.
- mTLS добавляет операционную нагрузку (ротация сертификатов) — принята
  владельцем сознательно (Q3-c).
- До юр-гейтов ADR-009 сервис standalone: интеграция в backend —
  отдельный шаг после подтверждения провайдеров.

## Related Documents

- ADR-004 (Cloud Subscription Requirement) — уточнён в части топологии.
- ADR-009 (Payment Model) — провайдеры/юрисдикция вне scope.
- ADR-010 / ADR-034 — deployment и БД.
- `docs/knowledge/06-Backend/Accounts Billing and Entitlements.md`.
- `docs/superpowers/specs/2026-12-25-billing-server-design.md`.