# Client Application

Общий UI shell и application composition (Preact + Vite, цель Chromium 53 — LG webOS 4+).

## Backend wiring (ADR-030 app-wiring, срез 1)

Этот срез подключает клиент к бэкенду `backend/cmd/omp-server`:
email-логин (passwordless код по email), сессионный слой, userdata-транспорт
(`@omp/userdata-transport`, PR #64), регистрация устройства.

- **Адрес бэкенда**: конфигурация в `localStorage` под ключом `omp.config.v1`.
  Пустое значение = same-origin (сервер раздаёт и статику, и API). Задаётся в
  разделе «Backend» экрана Настройки и применяется после перезапуска.
- **Dev-прокси**: `vite.config.ts` проксирует `/v1` → `http://localhost:8080`,
  чтобы разработка шла на локальном `omp-server` без пересборки.
- **Сессия**: `omp.session.v1` — `{token, accountId}`, хранится в
  `localStorage` (принят риск XSS для MVP, токен отзывается logout'ом и TTL
  30 дней на стороне сервера). Device id — `omp.device.v1` (UUIDv7,
  сгенерирован один раз на установку через `@omp/userdata`).
- **Логин**: `POST /v1/auth/email/code` → `POST /v1/auth/email/verify` →
  сессия. В dev-режиме код письма виден **только в серверном логе**
  (`DEV_EMAIL_EXPOSE_CODES=1` в `backend/cmd/omp-server`, см.
  `backend/internal/auth/provider.go`) — не в HTTP-ответе и не в UI.
- **Регистрация устройства**: после успешного входа вызывается
  `POST /v1/devices/register` с персистентным `deviceId` и платформой
  (`mobile`/`desktop`/`tv`). Сбой регистрации не ломает вход — повтор при
  следующем запуске.

### Локальная проверка логина

1. Запустить бэкенд: `cd backend && DEV_EMAIL_PROVIDER=1 DEV_EMAIL_EXPOSE_CODES=1 go run ./cmd/omp-server`
   (требуется Postgres с миграциями `0001`–`0010`, см. `backend/internal/db` и `backend/cmd/README.md` для `DATABASE_URL` / `PAIRING_TOKEN_KEY`).
2. `pnpm --filter @omp/client dev` — клиент на `http://localhost:5173`, `/v1`
   проксируется на бэкенд.
3. На экране входа ввести email → получить код (в серверном логе бэкенда) →
   ввести код → сессия создается, появляется экран Настройки с разделом
   «Аккаунт».

### Вне этого среза

- Pairing (обе стороны: QR, poll-secret, камера) — отдельное ТЗ, QR-библиотека
  как новая зависимость не одобрена владельцем.
- SyncEngine + локальное IndexedDB-хранилище на клиенте (транспорт уже
  доступен как сервис).
- apps/mobile (React Native, ADR-022) — отдельное ТЗ.
- production email-провайдер, `SetDeviceVerifyMinVersion`, WS `/v1/events`,
  refresh-токены.
