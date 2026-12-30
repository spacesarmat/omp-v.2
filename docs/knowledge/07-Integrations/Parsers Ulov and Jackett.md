---
type: integration
status: active
date: 2026-12-26
tags: [integrations, parsers, ulov, jackett, nginx]
---

# Parsers Ulov and Jackett

Два torrent-парсера, развёрнутых compose-стеком server-side (design
`docs/superpowers/specs/2026-12-26-parsers-billing-design.md` §5.1-5.3;
решения владельца 2026-12-26): **Ulov** - агрегатор трекеров (Rust,
Jackett-совместимый API), **Jackett** - indexer proxy. Управление - через
`omp-billing`: реестр (вариант 1 «реестр + статус») + health-статусы -
[[06-Backend/OMP Billing Service|OMP Billing Service]]. Доступ к парсерам
**открыт всем** (без подписки и без auth-гейта - решение владельца). Топология
compose/сети/env/bootstrap - [[06-Backend/Deployment Stack|Deployment Stack]].

## Ulov

- Образ: `ghcr.io/trinity-aml/ulov:1.0.1` (pin; multi-arch amd64+arm64).
  **flaresolverr-rust + Xvfb + Chromium libs - внутри образа**: отдельный
  контейнер flaresolverr НЕ добавляется (требование «flaresolverr-rust»
  выполнено встроенным бинарём; standalone - только если Jackett понадобится
  CF-обход, follow-up).
- Лицензия: GPL-3.0 (дизайн §3; для кода OMP не влияет - отдельный процесс).
- Порт 9117; volume `./ulov-data:/data` (init.yaml, crontab, Data/ - torrent
  DB, cookies, логи); образ работает под **uid 1000** (на хосте каталог
  должен принадлежать uid 1000).
- Конфиг `ulov-data/init.yaml` (из official release 1.0.1 `init.yaml.example`,
  4 значения изменены по дизайну §5.3): `listenip: "any"`, `listenport: 9117`,
  **`apikey: ""` - открытый поиск (решение владельца)**, `scheduler: true` +
  `schedulerfile: "crontab"` (in-process планировщик, system-cron не нужен -
  НЕ ставить системный crontab, jobs выполнялись бы дважды), `openstats: true`,
  `opensync: false` (sync-контур не нужен), evercache `maxOpenWriteTask: 500`
  (4 GB+ RAM; минимум 2 GB → 200-300), flaresolverr defaults
  (`browser_backend: cloakbrowser`, `headless: false`).
- `stop_grace_period: 120s` (браузеру CF нужно время на корректное
  завершение); healthcheck `GET /health`.

## Jackett

- Образ: `lscr.io/linuxserver/jackett:v0.25.282-ls78` (pin linuxserver;
  актуальный 0.25.x на момент проверки 2026-12-26; amd64+arm64).
- Лицензия: GPL-2.0 (дизайн §3).
- Порт 9117; volume `./jackett-config:/config` - **ОБЯЗАТЕЛЬНО persist**
  (`ServerConfig.json`: API-ключ генерируется при первом старте и должен
  переживать рестарты); env `PUID/PGID/TZ`.
- **apikey всегда требуется** (query-параметр `apikey`); `/health` -
  анонимный; management - cookie-based `/UI` (доступен только внутри
  compose-сети; для bootstrap достаточно файла `ServerConfig.json`).

## nginx-маршрутизация (единая публичная точка)

`nginx:1.28-alpine`, `${OMP_PROXY_PORT:-8088}:80`; server-блок рендерится из
`nginx/templates/omp.conf.template` entrypoint-ом образа через envsubst при
старте контейнера (envsubst подставляет ТОЛЬКО env-переменные -
`${JACKETT_API_KEY}`; остальные `$var` - runtime-переменные nginx, не
затронуты). envsubst подставляет и внутри комментариев - в template ключ
упоминается только без `$`/`{}` (единственная скобочная ссылка = точка
инъекции; скобочная ссылка в комментарии ранее проливала ключ в rendered
conf, ZimaOS 2026-12-27). Пустой `nginx/templates/default.conf.template`
рендерится в `conf.d/default.conf`, перекрывая встроенный - иначе
default.conf становится default-server и затеняет omp.conf (все маршруты
404 на свежем контейнере; ZimaOS 2026-12-27). Таблица:

| Location | Действие |
|---|---|
| `/v1/billing/admin/` (+ `= /v1/billing/admin`) | **403** - admin не проксируется (internal-сеть only) |
| `/v1/billing/` | → `omp-billing:8091`, **префикс сохранён** (биллинг роутит под `/v1/billing/*` сам) |
| `/v1/parsers/ulov/{health, api/v1.0/torrents, torznab/api, api/v2.0/indexers/<t>/results[/torznab/api]}` | → `ulov:9117/...`, **префикс stripped** (regex-rewrite); инъекции apikey нет - Ulov открыт (`apikey: ""`) |
| `/v1/parsers/ulov/*` (прочее: /settings, /admin/*, /dev/*, /cron/*, /jsondb/*) | **403** |
| `/v1/parsers/jackett/{health, all, torznab, api/v2.0/indexers/<id>/results[/torznab/api]}` | → `jackett:9117/...`, **префикс stripped + инъекция `?apikey=`** |
| `/v1/parsers/jackett/*` (прочее: /UI, server config, management) | **403** |

**Allowlist (PR #86, security):** публично доступны только search/health-пути.
Regex-локации nginx проверяются ДО prefix catch-all'ов, поэтому разрешённые
пути проксируются, а всё остальное под префиксами парсеров получает 403 до
форвардинга и до инъекции ключа. Это обязательно: Ulov/Jackett считают
запросы от nginx «локальной сетью» (private IP), их собственные guard'ы
(`apikey: ""`, `/cron/*` из private) пустили бы public-клиентов к admin-
поверхностям.

Инъекция Jackett-apikey (единственная точка ввода ключа):

1. `${JACKETT_API_KEY}` подставляется в template при старте контейнера -
   литеральный ключ живёт в rendered `conf.d/omp.conf`, **никогда не хранится
   в реестре/ответах API** (решение senior Q2, подтверждено владельцем).
2. `rewrite ... break` снимает префикс и приклеивает `?apikey=<key>`; т.к.
   replacement не заканчивается на `?`, nginx **дописывает исходный query один
   раз** после apikey (запрос `?query=ubuntu` форвардит ровно один
   `query=ubuntu`; без args - только ключ). `proxy_pass` без URI форвардит
   rewritten URI. Инъекция действует только на allowlist-пути (search/health;
   `/health` лишний параметр игнорирует).
3. Ротация: правка `JACKETT_API_KEY` в `.env` → `docker compose up -d nginx`
   (recreate; `nginx -s reload` envsubst НЕ переигрывает).

Proxy-заголовки (Host, X-Real-IP, X-Forwarded-For/Proto) ставятся для
log-fidelity: backend XFF не доверяет (читает socket peer), парсерам клиентский
IP не нужен.

## Интеграция с реестром (omp-billing)

- Реестр хранит для каждого парсера `kind, name, internalBaseUrl,
  publicBaseUrl, enabled` + кэшированный health-статус (поллинг
  `GET {internal_base_url}/health`, 15 s / TTL 30 s); **ключей нет** -
  открытый `GET /v1/billing/parsers` отдаёт только metadata + status;
  **`internalBaseUrl` в публичный ответ НЕ входит** (PR #86: internal-адреса
  compose-сети не светятся анонимному клиенту; mobile использует только
  `publicBaseUrl`).
- Seed при первом запуске из `ULOV/JACKETT_PUBLIC_BASE_URL` (`.env`; public-
  адреса «как видны через nginx» - зависят от топологии прокси).
- Клиенты строят URL поиска как `registry.publicBaseUrl + путь эндпоинта`
  (например, `/v1/parsers/ulov/api/v1.0/torrents?search=…`), НЕ доверяя
  absolute-ссылкам в ответах парсеров: path-prefix rewrite не переписывает
  absolute links (caveat дизайна §5.1).
- Открытый доступ = трафик поиска идёт напрямую к парсерам через nginx;
  биллинг не в критическом пути поиска (вариант 1 «реестр + статус»; шлюз и
  lifecycle-варианты отклонены - дизайн §4).

## Mobile search consumer

Мобильное приложение (`apps/mobile`, spec
`docs/superpowers/specs/2026-12-28-mobile-parsers-search-design.md`) - первый
публичный consumer поиска парсеров:

- **Endpoint:** единый Jackett-совместимый путь для обоих парсеров -
  `GET {publicBaseUrl}/api/v2.0/indexers/all/results?query=<q>`
  (`all` = все indexers/трекеры сразу). Fan-out по **enabled**-парсерам
  реестра: `src/services/parsersSearch.ts` (`searchParsers`) получает
  записи из `src/services/billing.ts` (`getParsers()` → metadata +
  `publicBaseUrl`; internal-адреса клиенту не светятся, PR #86).
- **nginx:** allowlist уже покрывает этот путь для обоих парсеров
  (regex-локации `api/v2\.0/indexers/[^/]+/results` в
  `omp.conf.template`) - изменений инфраструктуры не потребовалось;
  Jackett-apikey-инъекция работает как прежде.
- **Fail-safe:** любой per-parser сбой (сеть/не-2xx/non-JSON/timeout
  20 s) → `failedParsers` + tag-only лог (ADR-023, тела ответов не
  логируются); частичный успех допустим - выжившие парсеры отдают
  результаты; клиентская сортировка `sortResults` (seeds/peers/date/size,
  nulls всегда последние).
- **Handoff в TorrServer:** результат с magnet-ссылкой (`canDownload`)
  можно отправить в выбранный TorrServer-источник -
  `src/services/torrentHandoff.ts` (`addMagnetToSource`): credentials из
  SecretStore + trust из подтверждённого fingerprint →
  `@omp/torrserver` `addTorrent`; `TorrServerAuthError` (401) →
  `auth_failed` → UI открывает credentials-модалку (trust-flow parity,
  Greptile PR #85 F8). UI-секция «Поиск раздач» - в
  `src/ui/TorrServerScreen.tsx`.

## Не реализовано (gates / separate ТЗ)

- Поиск по парсерам в mobile-приложении - **реализован** (2026-12-28:
  `services/parsersSearch.ts` + `services/torrentHandoff.ts` + секция
  «Поиск раздач» в TorrServerScreen; см. «Mobile search consumer» выше).
- Standalone flaresolverr-контейнер для Jackett CF-обхода - follow-up.
- TLS-сертификаты - операционная задача (MVP - HTTP за прокси, ADR-032).

## Related

- ADR-037 (биллинг-топология), ADR-032 (plaintext MVP), ADR-034 (pgrust/compose).
- [[06-Backend/OMP Billing Service|OMP Billing Service]],
  [[06-Backend/Deployment Stack|Deployment Stack]].
- Design: `docs/superpowers/specs/2026-12-26-parsers-billing-design.md` §5.1-5.3.