# Docker

`docker-compose.yml` - dev/production-стек серверной части: `omp-server`
(образ из `backend/Dockerfile`) + pgrust (`malisper/pgrust:v0.4-beta`).
Конфиг - только через env: `cp .env.example .env` и заполнить секреты
(`POSTGRES_PASSWORD`, `PAIRING_TOKEN_KEY`, `BILLING_ADMIN_KEY`); `.env`
gitignored. Секретов в compose-файле нет. Решение - ADR-034.

## Парсеры + биллинг + nginx (design 2026-12-26 §5.1-5.3)

Стек дополнен сервисами `omp-billing` (реестр парсеров, build из
`core/rust`, без host-портов), `ulov` (`ghcr.io/trinity-aml/ulov:1.0.1`),
`jackett` (`lscr.io/linuxserver/jackett:v0.25.282-ls78`) и `nginx`
(единая публичная точка, `${OMP_PROXY_PORT:-8088}:80`). Сети: `frontend`
(nginx ↔ omp-server/omp-billing/ulov/jackett) и `internal` (billing/db ↔
omp-server/db, `internal: true` - без gateway). Host-порты публикуют только
`omp-server` и `nginx` (interim-топология: nginx фронтит `/v1/billing/*` и
`/v1/parsers/*`, omp-server пока со своим портом).

Маршруты nginx (`nginx/templates/omp.conf.template`, рендерится entrypoint-ом
образа через envsubst - `${JACKETT_API_KEY}` подставляется из env nginx).
`nginx/templates/default.conf.template` - намеренно пустой (comment-only):
entrypoint рендерит КАЖДЫЙ `templates/*.template` в `conf.d/<name>.conf` при
старте, поэтому он перекрывает встроенный образ `conf.d/default.conf`. Без
него default.conf грузится первым (алфавитный порядок include) и становится
default-server для :80, затеняя omp.conf - все маршруты 404 на свежем
контейнере (ZimaOS-деплой 2026-12-27; deploy-side `rm default.conf` внутри
контейнера эфемерен - пересоздание возвращает regression). envsubst
подставляет переменные и внутри комментариев, поэтому в template ключ
упоминается только без `$`/`{}` - единственная скобочная ссылка на
`JACKETT_API_KEY` это точка инъекции в rewrite-строке Jackett.
Публично доступны ТОЛЬКО search/health-пути парсеров (explicit allowlist;
всё остальное под префиксами парсеров - 403: admin-поверхности парсеров
считают запросы от nginx «локальной сетью», поэтому public-клиент не должен
их достигать):

| Путь | Действие |
|---|---|
| `/v1/billing/admin/*` | 403 (admin - только internal-сеть) |
| `/v1/billing/*` | → `omp-billing:8091`, префикс сохранён |
| `/v1/parsers/ulov/{health,api/v1.0/torrents,torznab/api,api/v2.0/indexers/<t>/results[/torznab/api]}` | → `ulov:9117/...`, префикс strip |
| `/v1/parsers/ulov/*` (остальное: /settings, /admin/*, /dev/*, /cron/*, /jsondb/*) | **403** |
| `/v1/parsers/jackett/{health,all,torznab,api/v2.0/indexers/<id>/results[/torznab/api]}` | → `jackett:9117/...`, префикс strip + инъекция `?apikey=` |
| `/v1/parsers/jackett/*` (остальное: /UI, server config, management) | **403** |

### Bootstrap Jackett API key (первый запуск)

0. **До любого `docker compose up`** заполнить `.env`: `POSTGRES_PASSWORD`,
   `PAIRING_TOKEN_KEY` и `BILLING_ADMIN_KEY` (64 hex). Compose интерполирует
   конфигурацию до выбора сервисов, поэтому required-выражения
   `${POSTGRES_PASSWORD:?...}` / `${PAIRING_TOKEN_KEY:?...}` /
   `${BILLING_ADMIN_KEY:?...}` валят даже `docker compose up -d jackett` при
   пустых значениях. (`JACKETT_API_KEY` заполняется позже - шаг 3.)
1. `docker compose up -d jackett` - при первом старте Jackett генерирует
   API-ключ в `jackett-config/ServerConfig.json` (volume ОБЯЗАТЕЛЬНО persist).
2. Прочитать ключ: `jackett-config/ServerConfig.json` (поле `ApiKey`). UI
   Jackett (`/UI`, cookie-based) доступен только внутри compose-сети - для
   bootstrap достаточно файла.
3. Вписать в `.env` → `JACKETT_API_KEY=<ключ>`; заполнить также
   `ULOV_PUBLIC_BASE_URL` / `JACKETT_PUBLIC_BASE_URL` (адрес nginx).
4. Пересоздать nginx: `docker compose up -d nginx` (envsubst выполняется при
   старте контейнера; `nginx -s reload` новый ключ не подхватывает).
5. Реестр биллинга сеидится при первом старте `omp-billing` из
   `ULOV/JACKETT_PUBLIC_BASE_URL` (только если реестр пуст); правки -
   admin-API с заголовком `X-Billing-Admin-Key` (internal-сеть).

### Утилизация volumes

- `ulov-data/` (init.yaml, crontab, Data/) - образ работает под **uid 1000**:
  на хосте каталог должен принадлежать uid 1000 (`sudo chown -R 1000:1000
  ulov-data`), иначе Ulov не сможет писать Data/.
- `jackett-config/` - владелец определяется PUID/PGID (default 1000:1000).
- `pgrust-data` - именованный volume, не трогать вручную.

### ZimaOS (192.168.1.191)

Целевой деплой - Docker на ZimaOS (решение владельца 2026-12-26). Креды -
в ledger (gitignored), не в репо. RAM: рекомендация 4 GB+ свободно (Ulov
evercache 500 + браузер CF ~800 MB временно + Jackett ~400 MB + billing
~100 MB); минимум 2 GB - тогда `evercache.maxOpenWriteTask` в
`ulov-data/init.yaml` снизить до 200-300. Диск: 20 GB+ под `Data/fdb`.
Образ billing - x86_64-only (musl target); ARM-сервер потребует смены target.
