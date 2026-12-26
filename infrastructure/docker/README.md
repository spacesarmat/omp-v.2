# Docker

`docker-compose.yml` — dev/production-стек серверной части: `omp-server`
(образ из `backend/Dockerfile`) + pgrust (`malisper/pgrust:v0.4-beta`).
Конфиг — только через env: `cp .env.example .env` и заполнить секреты
(`POSTGRES_PASSWORD`, `PAIRING_TOKEN_KEY`); `.env` gitignored. Секретов в
compose-файле нет. Решение — ADR-034.

## Парсеры + биллинг + nginx (design 2026-12-26 §5.1–5.3)

Стек дополнен сервисами `omp-billing` (реестр парсеров, build из
`core/rust`, без host-портов), `ulov` (`ghcr.io/trinity-aml/ulov:1.0.1`),
`jackett` (`lscr.io/linuxserver/jackett:v0.25.282-ls78`) и `nginx`
(единая публичная точка, `${OMP_PROXY_PORT:-8088}:80`). Сети: `frontend`
(nginx ↔ omp-server/omp-billing/ulov/jackett) и `internal` (billing/db ↔
omp-server/db, `internal: true` — без gateway). Host-порты публикуют только
`omp-server` и `nginx` (interim-топология: nginx фронтит `/v1/billing/*` и
`/v1/parsers/*`, omp-server пока со своим портом).

Маршруты nginx (`nginx/templates/omp.conf.template`, рендерится entrypoint-ом
образа через envsubst — `${JACKETT_API_KEY}` подставляется из env nginx):

| Путь | Действие |
|---|---|
| `/v1/billing/admin/*` | 403 (admin — только internal-сеть) |
| `/v1/billing/*` | → `omp-billing:8091`, префикс сохранён |
| `/v1/parsers/ulov/*` | → `ulov:9117/*`, префикс strip |
| `/v1/parsers/jackett/*` | → `jackett:9117/*`, префикс stripped + инъекция `?apikey=` |

### Bootstrap Jackett API key (первый запуск)

1. `docker compose up -d jackett` — при первом старте Jackett генерирует
   API-ключ в `jackett-config/ServerConfig.json` (volume ОБЯЗАТЕЛЬНО persist).
2. Прочитать ключ: `jackett-config/ServerConfig.json` (поле `ApiKey`). UI
   Jackett (`/UI`, cookie-based) доступен только внутри compose-сети — для
   bootstrap достаточно файла.
3. Вписать в `.env` → `JACKETT_API_KEY=<ключ>`; заполнить также
   `ULOV_PUBLIC_BASE_URL` / `JACKETT_PUBLIC_BASE_URL` (адрес nginx) и
   `BILLING_ADMIN_KEY` (64 hex).
4. Пересоздать nginx: `docker compose up -d nginx` (envsubst выполняется при
   старте контейнера; `nginx -s reload` новый ключ не подхватывает).
5. Реестр биллинга сеидится при первом старте `omp-billing` из
   `ULOV/JACKETT_PUBLIC_BASE_URL` (только если реестр пуст); правки —
   admin-API с заголовком `X-Billing-Admin-Key` (internal-сеть).

### Утилизация volumes

- `ulov-data/` (init.yaml, crontab, Data/) — образ работает под **uid 1000**:
  на хосте каталог должен принадлежать uid 1000 (`sudo chown -R 1000:1000
  ulov-data`), иначе Ulov не сможет писать Data/.
- `jackett-config/` — владелец определяется PUID/PGID (default 1000:1000).
- `pgrust-data` — именованный volume, не трогать вручную.

### ZimaOS (192.168.1.191)

Целевой деплой — Docker на ZimaOS (решение владельца 2026-12-26). Креды —
в ledger (gitignored), не в репо. RAM: рекомендация 4 GB+ свободно (Ulov
evercache 500 + браузер CF ~800 MB временно + Jackett ~400 MB + billing
~100 MB); минимум 2 GB — тогда `evercache.maxOpenWriteTask` в
`ulov-data/init.yaml` снизить до 200–300. Диск: 20 GB+ под `Data/fdb`.
Образ billing — x86_64-only (musl target); ARM-сервер потребует смены target.
