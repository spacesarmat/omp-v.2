---
type: domain
status: active
date: 2026-12-26
tags: [backend, deployment, docker, infrastructure]
---

# Deployment Stack

Docker Compose-стек серверной части: `infrastructure/docker/docker-compose.yml`
(ADR-034; решение владельца 2026-12-26 — целевой деплой Docker на ZimaOS
192.168.1.191). Конфиг — только через env; секреты — в gitignored `.env`
(в compose-файле секретов нет). Полная процедура — `infrastructure/docker/README.md`.
Топология парсеров/биллинга — дизайн
`docs/superpowers/specs/2026-12-26-parsers-billing-design.md` §5.1;
сервис: [[06-Backend/OMP Billing Service|OMP Billing Service]].

## Сервисы

| Сервис | Образ/build | Сети | Published ports | Заметки |
|---|---|---|---|---|
| `db` | `malisper/pgrust:v0.4-beta` | internal | нет | volume `pgrust-data`; healthcheck `psql SELECT 1` |
| `omp-server` | build `../../backend` | internal + frontend | `${OMP_SERVER_PORT:-8080}:8080` | env: `DATABASE_URL` (embedded + URL-encoded override), `PAIRING_TOKEN_KEY` (обязателен), `DEV_EMAIL_PROVIDER` (default 1), `DEV_EMAIL_EXPOSE_CODES`; depends_on db healthy |
| `omp-billing` | build context `../../core/rust`, dockerfile `crates/omp-billing/Dockerfile` | internal + frontend | нет | env: `DATABASE_URL`, `ADDR=:8091`, `BILLING_ADMIN_KEY` (обязателен, `:?`), `ULOV/JACKETT_PUBLIC_BASE_URL` (seed); depends_on db healthy; healthcheck bash `/dev/tcp` → `/healthz` (follow-up: curl в образе) |
| `ulov` | `ghcr.io/trinity-aml/ulov:1.0.1` (pin, multi-arch) | frontend | нет | volume `./ulov-data:/data` (uid 1000); `TZ`; `stop_grace_period: 120s`; healthcheck `curl /health` |
| `jackett` | `lscr.io/linuxserver/jackett:v0.25.282-ls78` (pin) | frontend | нет | volume `./jackett-config:/config` (ServerConfig.json persist); `PUID/PGID/TZ`; healthcheck busybox `wget /health` |
| `nginx` | `nginx:1.28-alpine` | frontend | `${OMP_PROXY_PORT:-8088}:80` | единая публичная точка; `nginx.conf:ro` + `templates:ro`; env `JACKETT_API_KEY` (envsubst при старте); пустой `templates/default.conf.template` перекрывает встроенный `conf.d/default.conf` (иначе default.conf = default-server, затеняет omp.conf → все маршруты 404 на свежем контейнере, ZimaOS 2026-12-27); depends_on billing/ulov/jackett/omp-server (service_started) |

Порт-ы публикуют только `omp-server` и `nginx`; `db` / `omp-billing` /
парсеры — internal only.

## Сети

- `frontend` (bridge): nginx ↔ omp-server / omp-billing / ulov / jackett.
- `internal` (bridge, `internal: true` — без gateway/outbound): omp-billing ↔
  db и omp-server ↔ db (оба сервиса dual-homed: frontend + internal).

## Переменные `.env` (из `.env.example`)

- БД: `POSTGRES_USER`, `POSTGRES_PASSWORD` (только URL-safe chars или явный
  `DATABASE_URL` override — percent-encoded), `POSTGRES_DB`.
- omp-server: `PAIRING_TOKEN_KEY` (64 hex), `DEV_EMAIL_PROVIDER`,
  `DEV_EMAIL_EXPOSE_CODES` (только local debug), `OMP_SERVER_PORT=8080`.
- omp-billing: `BILLING_ADMIN_KEY` (64 hex; ОБЯЗАТЕЛЕН — compose не стартует
  без него, `:?`), `ULOV_PUBLIC_BASE_URL`, `JACKETT_PUBLIC_BASE_URL` (public-
  адреса через nginx; синхронизировать с `OMP_PROXY_PORT`/хостом).
- nginx: `OMP_PROXY_PORT=8088`, `JACKETT_API_KEY` (из
  `jackett-config/ServerConfig.json` после первого старта).
- Прочее: `TZ=Europe/Moscow`; опционально `PUID/PGID` (jackett, default
  1000:1000).

## Bootstrap procedure (первый запуск)

1. `cp .env.example .env`; заполнить `POSTGRES_PASSWORD`, `PAIRING_TOKEN_KEY`,
   `BILLING_ADMIN_KEY` (64 hex).
2. `docker compose up --build` (или по сервисам).
3. Ключ Jackett: при первом старте `jackett` генерирует API-ключ в
   `jackett-config/ServerConfig.json` (поле `ApiKey`; volume ОБЯЗАТЕЛЬНО
   persist) → вписать в `.env` `JACKETT_API_KEY` → пересоздать nginx:
   `docker compose up -d nginx` (envsubst выполняется при старте контейнера;
   `nginx -s reload` новый ключ НЕ подхватывает).
4. Реестр биллинга сеидится при первом старте `omp-billing` из
   `ULOV/JACKETT_PUBLIC_BASE_URL` (только если реестр пуст); правки —
   admin-API с `X-Billing-Admin-Key` (internal-сеть).
5. Владельцы каталогов на хосте: `ulov-data/` — uid 1000
   (`sudo chown -R 1000:1000 ulov-data`); `jackett-config/` — PUID/PGID
   (default 1000:1000); `pgrust-data` — именованный volume, не трогать.

Маршруты nginx (рендер из `nginx/templates/omp.conf.template`):
`/v1/billing/admin/*` → 403; `/v1/billing/*` → `omp-billing:8091` (префикс
сохранён); parser-маршруты — **allowlist search/health-путей** (PR #86):
Ulov `health|api/v1.0/torrents|torznab/api|api/v2.0/indexers/<t>/results/torznab/api`
→ `ulov:9117` (strip); Jackett `health|all|torznab|api/v2.0/indexers/<id>/results[/torznab/api]`
→ `jackett:9117` (strip + инъекция `?apikey=`); всё прочее под префиксами
парсеров → 403 — таблица и механизм —
[[07-Integrations/Parsers Ulov and Jackett|Parsers Ulov and Jackett]].

## ZimaOS (целевой деплой)

Docker на ZimaOS 192.168.1.191 (решение владельца 2026-12-26). Креды — в
ledger (gitignored), не в репо. RAM: рекомендация 4 GB+ свободно (Ulov evercache
500 + браузер CF ~800 MB временно при резолве + Jackett ~400 MB + billing
~100 MB); минимум 2 GB — тогда `evercache.maxOpenWriteTask` в
`ulov-data/init.yaml` снизить до 200–300. Диск: 20 GB+ под `Data/fdb`. Образ
billing — x86_64-only (musl target); ARM-сервер потребует смены target.

## Interim-топология (ADR-037 §6 — follow-up)

Interim-вариант (принят владельцем, дизайн §5.1): nginx фронтит только
`/v1/billing/*` и `/v1/parsers/*`; `omp-server` сохраняет свой host-порт —
два entry-point (omp-server:8080 + nginx:8088). Правило ADR-037 §6 «веб/
мобильный клиент ходит через тот же base URL omp-server» в этом scope
нарушено намеренно; фиксируется здесь как interim + follow-up: перевести
omp-server за прокси отдельным шагом (снятие host-порта + миграция сохранённых
mobile baseUrl). Mobile-биллинг-клиент ходит в nginx напрямую
(`BILLING_BASE_URL = http://192.168.1.191:8088` — решение владельца
2026-12-26; `apps/mobile/src/services/billing.ts`).

## Проверки (фактическое состояние)

- `docker compose config` — exit 0 со stub-env (отчёт compose-infra §5).
- Syntax nginx-конфига НЕ machine-валидирован (нет nginx-бинаря на машине
  разработки; `docker run` вне scope задачи) — residual-проблемы поймает e2e
  на ZimaOS при старте контейнера.
- Наличие curl внутри образа ulov не проверено (healthcheck использует curl
  по дизайну §3) — e2e на ZimaOS выявит.
- E2E всего стека (`docker compose up`) — не выполнялся; деплой отложен на
  ZimaOS (владелец).

## Related

- ADR-034 (pgrust Database and Docker Deployment), ADR-037 (§6 addressing —
  interim), ADR-010 (deployment topology), ADR-032 (plaintext MVP за прокси).
- `infrastructure/docker/README.md` — полная процедура; `.env.example`.
- [[06-Backend/OMP Billing Service|OMP Billing Service]],
  [[07-Integrations/Parsers Ulov and Jackett|Parsers Ulov and Jackett]].