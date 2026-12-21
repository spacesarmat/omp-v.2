# cmd

Точки входа исполняемых приложений backend.

## omp-server

Серверный бинарь backend — composition root, который поднимает всё доменное
API на одном HTTP-mux. Единственный runnable component на сегодня.

**Что обслуживает** (один `http.ServeMux`, два домена без пересечений):

- `/v1/auth/*` — email-login (ADR-005 MVP): `POST /v1/auth/email/code`,
  `POST /v1/auth/email/verify`, `POST /v1/auth/logout`;
- всё остальное — userdata/sync (ADR-030): `/v1/sync/*`, `/v1/pairing/*`,
  `/v1/devices/*`, `/v1/events` (WebSocket), `/v1/userdata`.

**Запуск.** При старте: конфиг из env → пул pgx (Ping) → встроенные миграции
(`internal/db`, таблица `schema_migrations`, fix-forward) → wiring доменов →
janitor-ticker (каждые 5 мин чистит истёкшие коды и сессии, закрывает F7) →
graceful shutdown по SIGINT/SIGTERM (10 s).

**Переменные окружения:**

| Переменная           | Обяз. | По умолчанию | Назначение                                              |
|----------------------|-------|--------------|---------------------------------------------------------|
| `DATABASE_URL`       | да    | —            | строка подключения PostgreSQL (pgx)                      |
| `ADDR`               | нет   | `:8080`      | адрес прослушивания HTTP                                 |
| `DEV_EMAIL_PROVIDER` | нет   | выкл         | `1`/`true` — dev email-провайдер (codes НЕ отправляются и НЕ логируются) |
| `DEV_EMAIL_EXPOSE_CODES` | нет | выкл      | `1`/`true` — ДОП. логировать plaintext-код (только локальная отладка; только вместе с `DEV_EMAIL_PROVIDER`) |
| `PAIRING_TOKEN_KEY`  | да    | —            | 64 hex-символа = 32 байта, ключ HMAC pairing-токенов     |

Значения `DATABASE_URL` и `PAIRING_TOKEN_KEY` никогда не логируются; ошибки
конфигурации называют переменную, но не её значение.

Без `DEV_EMAIL_PROVIDER` сервер завершается с ошибкой: production email-
провайдер ещё не подключён (follow-up ADR-005).

**Лимиты (rate limits):**

- auth: код — 3 / 15 мин на email; code и verify — 5 / мин на IP;
- sync push — 60 / мин на аккаунт; bootstrap — 10 / мин на аккаунт;
  wipe (`DELETE /v1/userdata`) — 3 / мин на аккаунт;
- register устройства — 10 / мин на аккаунт;
- pairing: start — 5 / мин на IP; preview — 10 / мин на IP; approve — 10 / мин
  на аккаунт; poll и cancel — 5 / мин на IP.

**Таймауты HTTP-сервера:** ReadHeader 5 s, Read 30 s, Write 30 s, Idle 120 s.
Write/Read-таймауты совместимы с долгими WebSocket-соединениями `/v1/events`
благодаря обёртке `hijackCleaner`, снимающей deadlines с hijack-соединения.

**Production TLS:** бинарь обслуживает plaintext HTTP (нативного TLS-листенера
в этом MVP нет). В production TLS терминируется реверс-прокси (nginx/caddy/
облачный балансировщик); не выставлять `:8080` в публичный интернет без TLS —
сессии и device-токены передаются bearer-заголовками. Нативный TLS-листенер —
follow-up.

**Ограничение pairing за прокси:** `POST /v1/pairing/start` строит поле `api=`
в QR из схемы запроса и заголовка `Host`; за TLS-прокси схема будет `http://`,
и клиент отклонит сопряжение fail-closed (сверка origin). Сервер НЕ доверяет
`X-Forwarded-Proto`/`X-Forwarded-Host` (решение владельца 2026-12-18), поэтому
pairing за прокси не работает до появления публичного origin-параметра
конфигурации (follow-up).

**Сборка:** `go build ./cmd/omp-server` (из каталога `backend/`).
