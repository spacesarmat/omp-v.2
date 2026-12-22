# ADR-030 app-wiring (срез 1): подключение apps/client к backend: дизайн

Дата: 2026-12-22. Объём подтверждён владельцем 2026-12-21/22 (вопросы 1:1):
**первый срез app-wiring — только apps/client, без pairing**; адрес backend —
конфигурация с dev-proxy и runtime-настройкой (localStorage); сессионный токен
хранится в localStorage; явный `timeoutMs` для `createXhrPort` — **15000**.

Основание: ADR-030 (follow-up «app-wiring (клиент)», строки 101–109, 138,
142–155), spec ADR-005 MVP (строка 39: «клиентская часть — app-wiring ТЗ»),
`docs/knowledge/04-Modules/User Data Transport.md` (Non-Goals: call-sites —
отдельная задача). Состояние на 2026-12-22 (verified explore-агентом):
ни у одного приложения нет call-site к backend; `@omp/userdata-transport`
(PR #64, 56 тестов) готов; сессионного слоя на клиенте нет; спеки app-wiring
не существовало — настоящий документ и есть то ТЗ.

## 1. Цель и границы

**Цель:** первый работающий call-site backend в клиенте: email-логин
(passwordless код), сессионный слой, userdata-транспорт с явным `timeoutMs`
и `X-Client-Version` (bare semver из `APP_VERSION`), регистрация устройства
после логина. Замкнуть цепочку «клиент → backend» без pairing.

**В границах:**
- зависимости `@omp/client`: `@omp/userdata` + `@omp/userdata-transport`
  (`workspace:*`). Ноль внешних зависимостей: UUIDv7 переиспользуется из
  `@omp/userdata` (`createUuid7`/`defaultUuid7`, fail-closed CSPRNG —
  verified `modules/userdata/src/uuid.ts`); QR-библиотека не нужна (pairing
  вне границ);
- `src/session/`: session-store (`token` + `accountId` в localStorage,
  ключ `omp.session.v1`; повреждённый JSON → «нет сессии», fail-safe) и
  персистентный `deviceId` (UUIDv7, ключ `omp.device.v1`, генерируется один
  раз на установку);
- `src/auth/`: auth-клиент поверх того же `HttpPort`
  (`POST /v1/auth/email/code`, `POST /v1/auth/email/verify`,
  `POST /v1/auth/logout`); типизированные ошибки
  (`invalid_email|invalid_code|code_expired|rate_limited|NETWORK_ERROR|
  BAD_RESPONSE` + HTTP-ветка);
- `src/services/`: композиционный корень — `createXhrPort({timeoutMs:15000})`
  → `createUserDataTransport({port, getToken: sessionStore, clientVersion:
  APP_VERSION, baseUrl: config})` → `ensureDeviceRegistered()`;
- конфигурация backend-base-URL: localStorage `omp.config.v1`, пустая строка
  = same-origin; поле в SettingsScreen; в dev — `vite.config.ts`
  `devServer.proxy` `/v1` → `http://localhost:8080`;
- UI: LoginScreen (email → код → сессия), кнопка Logout в SettingsScreen,
  i18n ru/en, роут `login`;
- тесты: unit на fake `HttpPort`/fake storage по существующим паттернам
  (кологированные `*.test.ts`, vitest).

**Вне границ (явно, не делать):**
- pairing (обе стороны: QR-рендер, камера, poll-secret, origin-параметр за
  прокси) — отдельное ТЗ; QR-библиотека как новая зависимость не
  одобрена владельцем;
- полный SyncEngine + локальное хранилище (IndexedDB) на клиенте —
  follow-up; в этом срезе транспорт доступен как сервис (push/pull/bootstrap
  вызываются), wiring движка синхронизации — отдельная задача;
- apps/mobile (React Native, ADR-022) — отдельное ТЗ;
- production email-провайдер (ADR-005 follow-up), refresh-токены, список/
  отзыв сессий, telegram-login, WS `/v1/events`.

## 2. Архитектура

```
LoginScreen / SettingsScreen
        │
  services/backend.ts  (композиция, единственное место сборки)
   ├── createXhrPort({ timeoutMs: 15000 })        ← явный таймаут (ADR-030)
   ├── createAuthClient({ port })                 ← /v1/auth/*
   └── createUserDataTransport({ port,
         getToken: sessionStore,                  ← NO_TOKEN fail-fast (PR #64)
         clientVersion: APP_VERSION,              ← 'v0.1.0' as-is;
         baseUrl: config.backendBaseUrl })           'v'-strip внутри транспорта
```

- **getToken-seam**: transport получает токен из session-store; без логина
  запросы к sync не уходят вовсе (fail-fast, пинится тестами транспорта).
- **X-Client-Version**: в фабрику передаётся `APP_VERSION` (`'v0.1.0'`) как
  есть — снятие 'v'-префикса и валидация `/^\d+\.\d+\.\d+$/` уже реализованы
  и запинены в `userdata-transport` (`clientVersionHeader`, client.ts:52).
  В сервисных тестах пиним именно passthrough-значение.
- **Регистрация устройства** (`ensureDeviceRegistered`, после успешного
  verify): `DeviceApi.registerDevice({deviceId, name, platform})` с
  session-токеном. `deviceId` — персистентный (один на установку);
  `platform` — маппинг из `parsePlatform` (значения уточняются в плане по
  `src/platform/`; сервер принимает любую строку 1–50 рун, backend
  `devices.go:262`); fallback `'desktop'`. Контракт идемпотентен: повторная
  регистрация того же deviceId тем же аккаунтом обновляет name/platform/last_seen
  (devices.go:233).
- **Отказ регистрации не блокирует логин**: сессия сохраняется; ошибка
  показывается и регистрация повторяется при следующем запуске.
  `409 device_account_conflict` (deviceId принадлежит другому аккаунту) —
  показываем ошибку, deviceId НЕ регенерируем автоматически (стабильность
  идентичности; решение владельца — отдельный кейс).
- **Logout**: `POST /v1/auth/logout` (session-only, 204) → очистка
  session-store → навигация на login. При сетевой ошибке — сессия всё равно
  очищается локально (fail-safe), ошибка логируется (`console.error` через
  `getLogoutError()` в SettingsScreen — собственный logger не вводим, чтобы не
  добавлять зависимость). Сбой очистки storage приоритетнее ошибки revoke
  (токен иначе остаётся на диске — shared-TV hazard); запись об ошибке
  сбрасывается на каждую попытку logout.
- **Splash/init не блокируется сетью**: `createAppInit()` остаётся
  synchronous-читанием localStorage (10 s splash-таймаут не затрагивается).
- **Конфигурация baseUrl применяется при следующем запуске** (композиция
  читает конфиг один раз) — MVP-упрощение, задокументировать в UI-подсказке.

## 3. Dev-режим

- `vite.config.ts`: `devServer.proxy: { '/v1': 'http://localhost:8080' }` —
  dev-клиент ходит в локальный `omp-server` same-origin.
- Для теста логина поднимать backend с `DEV_EMAIL_EXPOSE_CODES=1`: код
  виден **только в серверном логе** (verified `backend/internal/auth/
  provider.go` — exposeCodes добавляет код в лог-событие, не в HTTP-ответ).
  Никакого специального UI не требуется; инструкция — в apps/client README.

## 4. Тесты (vitest, существующие паттерны apps/client)

- `sessionStore.test.ts`: set/get/clear, персистенция, повреждённый JSON →
  «нет сессии» (fail-safe), отсутствие storage.
- `deviceId.test.ts`: стабильность между вызовами, генерация ровно один раз,
  UUIDv7-форма, injected randomSource для детерминизма.
- `authClient.test.ts` (fake `HttpPort`): пути/тела запросов; 202/200/204;
  маппинг 400 `invalid_email`, 401 `invalid_code`/`code_expired`, 429,
  `NETWORK_ERROR`, не-JSON тело → `BAD_RESPONSE`.
- `backendServices.test.ts`: Bearer подставляется из session-store;
  `clientVersion: APP_VERSION` passthrough (значение `'v0.1.0'`);
  `baseUrl` префиксуется; в `createXhrPort` уходит `timeoutMs: 15000`
  (assert через fake factory); `ensureDeviceRegistered` вызывает
  registerDevice с персистентным deviceId и отображённым platform; отказ
  регистрации не роняет логин.
- `config.test.ts`: валидация/персистентность baseUrl (пусто = same-origin,
  только http(s)-URL).
- Все существующие тесты workspace остаются зелёными; architecture-checks
  (импорт-ограничений не содержит — verified) проходят без правок.

## 5. Риски и смягчения

- **localStorage XSS → утечка session-токена**: принять для MVP (единственный
  прецедент в apps/client — settings/tmdb-кэш; токен отзывается logout'ом и
  TTL 30 дней); задокументировать в README; secure-storage — для RN-клиента.
- **Chromium 53 baseline**: без fetch; новый код следует паттерну tmdb-
  клиента (XHR в Promise); `crypto.getRandomValues` в Chromium 53 есть
  (verified: используется `@omp/userdata` с тем же baseline).
- **429 на code/verify**: показывать ошибку с `Retry-After`, если пришёл;
  без custom-UX сверх это.
- **Регистрация устройств и лимит 10/мин**: ретрай только при следующем
  запуске, без циклов.

## 6. Документация (обновляется в этом же PR)

- ADR-030: статус app-wiring — срез 1 выполнен (ссылка на PR);
- `apps/client/README.md`: настройка backend-URL, dev-proxy, DEV_EMAIL_
  EXPOSE_CODES-инструкция, описание storage-ключей;
- Roadmap/Dashboard — только если статус фазы меняется по факту.

## 7. Follow-ups (зафиксировать, не делать)

- SyncEngine + IndexedDB storage на клиенте (push/pull уже доступны через
  транспорт);
- pairing ТЗ (QR-библиотека — решение владельца; origin-параметр за прокси);
- apps/mobile wiring (secure-storage, камера);
- production email-провайдер; WS `/v1/events`; refresh-токены.