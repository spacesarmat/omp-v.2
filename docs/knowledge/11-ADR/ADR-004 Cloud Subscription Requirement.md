---
type: adr
id: ADR-004
status: approved
date: 2026-12-08
decision_owner: spacesarmat (repository owner)
tags: [adr, backend, billing]
---

# ADR-004: Cloud TorrServer Requires Active Subscription

## Status
Approved. Файл создан как восстановленная запись решения (первоначальный файл утрачен при пересоздании проекта); формулировка — из `11-ADR/Decision Log.md` и связанных документов.

## Decision
Cloud TorrServer полностью требует активную подписку, включая metadata и listing. Backend — источник истины для entitlement; клиентским флагам доверять нельзя.

## Related Documents
- ADR-003 (TorrServer Local and Cloud) — базовое разделение Local/Cloud
- `06-Backend/Accounts Billing and Entitlements.md`
- `06-Backend/Shared Infrastructure Open Decision.md`
- ADR-009 (Payment Model) — условия оплаты подписки
