# Client Application

Общий UI shell и application composition (Preact + Vite, цель Chromium 53 — LG webOS 4+).

## Сборка (classic IIFE, TV-client-phase)

Единый **classic IIFE-бандл** для всех платформ: Chromium 53 (webOS 4+) не
исполняет `<script type="module">`, а classic-скрипт исполняют и modern-браузеры.
`vite.config.ts` собирает `format: 'iife'` + `inlineDynamicImports` (single-chunk
policy) и через `transformIndexHtml`-плагин переписывает тег в
`<script defer src="./assets/index-*.js">` — `defer` обязателен (classic-скрипт
в `<head>` без него исполняется до `<div id="root">`; module-скрипты deferred
по умолчанию). Runtime-полифиллы (`Object.entries/values`, `padStart/padEnd`)
— `src/polyfills.ts`, импортируется **первым** в entry: в single-chunk IIFE
порядок исполнения = порядок импортов. Dev-server остаётся ESM (для modern).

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

## Sync (ADR-030 app-wiring, срез 2)

Синхронизация user data на клиенте: `@omp/userdata` (store + SyncEngine)
подключена сервисом `userDataSync` (`apps/client/src/services/userDataSync.ts`).

- **Хранилище**: per-account IndexedDB `omp-userdata-<accountId>`; device id —
  `omp.device.v1` (UUIDv7, один раз на установку, переживает смену аккаунта).
- **Жизненный цикл engine**: `start('app-start')` при старте приложения для
  возвращающейся сессии (после регистрации устройства) и
  `start('account-login')` при свежем логине; внутри сервиса — ожидание
  registration gate и идемпотентность по accountId. Интервал — 5 минут +
  событие `online`. `stop()` на logout.
- **Logout flow**: drain до очистки сессии — `stop()` → `awaitIdle()` →
  финальный push → `countOutbox()`. Outbox пуст (`cleared`) — БД аккаунта
  удаляется полностью; есть остаток (`unpushed`) — предупреждение в
  Настройках («Есть данные, не синхронизированные с сервером…») + backup-
  экспорт (desktop: download; tv/mobile: read-only overlay). Данные
  досинхронизируются при следующем входе в тот же аккаунт. Ошибка
  drain/удаления — fail-safe: logout не блокируется; blocked-удаление НЕ
  отменяется (запрос остаётся в очереди IndexedDB и завершится при
  закрытии блокирующих соединений) — консервативно: исход
  `{ state: 'unpushed', exportAvailable: false }`, стор не удерживается
  (same-name open ждёт за удалением в connection queue и увидит пустую БД),
  экспорт не предлагается; кросс-табная координация — follow-up.
- **409 `device_account_conflict`**: устройство привязано к другому аккаунту —
  собственный статус в Настройках («Устройство привязано к другому аккаунту —
  требуется перепривязка»), sync откладывается до перепривязки (follow-up,
  отдельное ТЗ).
- **Chromium 53**: модуль не трогает `globalThis` в production-путях (кроме
  inject-only `resolveCsprngSource`); app инъектит `randomId`/`uuidProvider`
  и IDBFactory; BigInt-free baseline (guard-тест + dist-скан).

## Вне этого среза

- Pairing (обе стороны: QR, poll-secret, камера) — отдельное ТЗ, QR-библиотека
  как новая зависимость не одобрена владельцем.
- apps/mobile (React Native, ADR-022) — отдельное ТЗ.
- production email-провайдер, `SetDeviceVerifyMinVersion`, WS `/v1/events`,
  refresh-токены.
