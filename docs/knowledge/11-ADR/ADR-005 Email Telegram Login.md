---
type: adr
id: ADR-005
status: approved
date: 2026-12-08
decision_owner: spacesarmat (repository owner)
tags: [adr, backend, auth]
---

# ADR-005: Email and Telegram as Linked Login Methods

## Status
Approved. Файл создан как восстановленная запись решения (первоначальный файл утрачен при пересоздании проекта); формулировка — из `11-ADR/Decision Log.md` и `06-Backend/Accounts Billing and Entitlements.md`.

## Decision
Email и Telegram планируются как связанные способы входа: один пользователь может привязать оба способа к одной учётной записи. Аутентификация и сессии — на Backend; user_id берётся из проверенной сессии, клиентским данным доверия нет.

## Related Documents
- `06-Backend/Accounts Billing and Entitlements.md`
- `08-Security/Security Principles.md`
- ADR-009 (Payment Model) — Account/Auth предшествет Billing
