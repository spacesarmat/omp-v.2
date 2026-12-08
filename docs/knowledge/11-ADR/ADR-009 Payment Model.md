---
type: adr
id: ADR-009
status: approved
date: 2026-12-08
decision_owner: spacesarmat (repository owner)
tags: [adr, backend, billing]
---

# ADR-009: Payment Model

## Status
Approved (архитектурная часть). **Реализация заблокирована** до выполнения Preconditions (см. ниже).

## Context
`06-Backend/Accounts Billing and Entitlements.md`: рассматриваются YooMoney и криптовалютные платежи; обязательны юридическая проверка, анализ возвратов, KYC/AML applicability и защита payment callbacks. Платёжные провайдеры подключаются только через adapters, не встраиваясь в доменную логику подписок. Backend — источник истины для entitlement; клиентским флагам доверять нельзя.

## Decision Drivers
- Решение владельца: поддержка **обеих платёжных моделей с старта** (фиат и крипта).
- Доменная логика подписок не должна зависеть от провайдера.
- Юридическая допустимость криптоплатежей зависит от юрисдикции, которая ещё не зафиксирована.

## Considered Options
- **1 — Только фиат** (YooMoney-подобный провайдер через adapter).
- **2 — Только крипта.**
- **3 — Обе модели сразу** (выбрано владельцем).

## Decision
Вариант **3 — фиат и крипта с начала**, при строгом соблюдении архитектурных ограничений:
- Каждый провайдер (фиат и крипто) — отдельный adapter с единым внутренним интерфейсом платежей; доменная логика подписок/entitlement не знает деталей провайдеров.
- Callback всех провайдеров: проверка подлинности, идемпотентность, защита от replay (Security Principles).
- Entitlement проверяется только на Backend (ADR-004: Cloud TorrServer требует активную подписку).

### Preconditions (blockers реализации)
1. **Юрисдикция/рынок целевой аудитории не зафиксирована** — определить до любой платёжной интеграции.
2. Юридическая проверка фиат-провайдера (договор, возвраты/chargebacks).
3. Отдельное юридическое заключение по криптоплатежам для выбранной юрисдикции: KYC/AML applicability, учётная политика, ограничения.
4. Архитектура adapters спроектирована так, чтобы добавление/отключение провайдера было конфигурацией.

## Consequences
- Двойная интеграционная работа и двойной юридический хвост — принятая цена решения владельца.
- Единый интерфейс adapters удерживает доменную логику чистой; отключение провайдера дёшево.
- До выполнения Preconditions платёжный код не пишется.

## Security and Platform Impact
- Secrets провайдеров — только на Backend, не в клиенте и не в логах.
- Payment callbacks: подпись/HMAC-проверка, allowlist IP где возможно, rate limits.
- Данные плательщиков: минимизация и определённые retention policies (Security Principles).

## Implementation / Migration
- Phase 4 (Backend): Account/Auth → Sp subscriptions/entitlement → Payment adapters (после Preconditions).
- Юрисдикция фиксируется отдельным решением владельца и записывается в этот ADR (раздел Amendment) или в связанный документ.

## Related Documents
- `06-Backend/Accounts Billing and Entitlements.md`
- `08-Security/Security Principles.md`
- ADR-004 (Cloud TorrServer требует подписку), ADR-005 (Email/Telegram login)
