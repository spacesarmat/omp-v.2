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

Заметка реализации (2026-12-21): email-MVP выполнен на backend — ветка `feat/adr005-auth-mvp` (миграция `0010_auth.sql`, пакет `backend/internal/auth`: accounts, email-коды, EmailProvider + dev-драйвер, персистентные сессии, `/v1/auth/*`). Дизайн — `docs/superpowers/specs/2026-12-21-adr005-auth-mvp-design.md` (утверждён владельцем 2026-12-21). Telegram-login — следующий ТЗ (схема forward-compatible: `accounts.email` nullable). Факты: `06-Backend/Accounts Billing and Entitlements.md`.

Заметка о серверном бинаре (2026-12-21, ветка `feat/server-binary`): backend стал запускаемым — `backend/cmd/omp-server` (composition root) применяет миграции при старте (`internal/db`, `schema_migrations`, fix-forward), обслуживает auth + userdata на одном mux, крутит janitor-ticker (истёкшие коды и сессии, закрывает F7) и делает graceful shutdown по SIGINT/SIGTERM. Production email-провайдер (SMTP/транзакционный сервис) — по-прежнему отдельный follow-up: без `DEV_EMAIL_PROVIDER=1` сервер не стартует (log-only dev-провайдер не для production).

## Decision
Email и Telegram планируются как связанные способы входа: один пользователь может привязать оба способа к одной учётной записи. Аутентификация и сессии — на Backend; user_id берётся из проверенной сессии, клиентским данным доверия нет.

## Related Documents
- `06-Backend/Accounts Billing and Entitlements.md`
- `08-Security/Security Principles.md`
- ADR-009 (Payment Model) — Account/Auth предшествет Billing
