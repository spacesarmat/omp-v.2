---
type: security-standard
status: proposed
tags: [security]
---

# Security Principles

- HTTPS для внешних соединений.
- user_id берётся из проверенной сессии; не доверять данным клиента.
- Проверять entitlement на Backend.
- PostgreSQL RLS и Redis namespace isolation, где применимо.
- Изоляция файлов, конфигураций, заданий и временных данных.
- Rate limits, quotas и audit чувствительных операций.
- Secrets не в клиенте и не в логах.
- Secure token storage.
- SSRF protection для пользовательских local service URLs.
- Egress controls; внутренние API не открывать в интернет.
- Signed updates и checksum.
- Проверка подлинности payment callbacks.
- Подпись, permissions и реальная изоляция сторонних плагинов.
- Backups и проверяемое восстановление.
- Минимизация данных и определённые retention policies.
