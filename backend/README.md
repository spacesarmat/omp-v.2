# Backend

Начальная архитектура — модульный монолит Go с доменными границами. Не выделять микросервисы заранее.

Домены-кандидаты: Account/Auth, Billing, Subscriptions/Entitlements, Gateway, Provisioning, Service Adapters, DHT coordination, Administration/Audit.

Физическая модель shared-инфраструктуры A/B/C не выбрана. Не принимать это решение без ADR и утверждения владельца.

## Docker

Образ серверной части: `backend/Dockerfile` (multi-stage Go build →
distroless/static:nonroot, миграции встроены в бинарь). Compose-стек:
`infrastructure/docker/docker-compose.yml` — `omp-server` + pgrust
(`malisper/pgrust:v0.4-beta`), конфиг только через env (`.env` из
`.env.example`, gitignored). Решение — [[11-ADR/ADR-034 pgrust Database and
Docker Deployment|ADR-034]].

Запуск: `cd infrastructure/docker && cp .env.example .env` (заполнить
`POSTGRES_PASSWORD`, `PAIRING_TOKEN_KEY`) → `docker compose up --build`.
