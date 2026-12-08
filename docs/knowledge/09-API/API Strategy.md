---
type: api-standard
status: proposed
tags: [api]
---

# API Strategy

REST — request/response; WebSocket — события и обновления состояния, где оправдано. OpenAPI для REST.

Контракты должны определять версию, auth, authorization, DTO, ошибки, timeout, pagination, rate limits и idempotency.

Breaking changes требуют плана миграции. Contract tests запускаются в CI. Не раскрывать внутренние модели БД через публичный API.
