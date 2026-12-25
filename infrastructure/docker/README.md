# Docker

`docker-compose.yml` — dev/production-стек серверной части: `omp-server`
(образ из `backend/Dockerfile`) + pgrust (`malisper/pgrust:v0.4-beta`).
Конфиг — только через env: `cp .env.example .env` и заполнить секреты
(`POSTGRES_PASSWORD`, `PAIRING_TOKEN_KEY`); `.env` gitignored. Секретов в
compose-файле нет. Решение — ADR-034.
