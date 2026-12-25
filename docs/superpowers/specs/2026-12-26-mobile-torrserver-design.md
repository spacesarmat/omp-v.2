# ТЗ: Mobile TorrServer — discovery, установка, привязка к WiFi (2026-12-26)

## Intent

Довести TorrServer-логику mobile-приложения (`apps/mobile`, React Native) от
UI-заглушек (Penpot-доска «TorrServer / Mobile», все кнопки no-op) до
рабочей логики:

1. Поиск запущенных TorrServer в LAN — реально, не demo-строки.
2. «Установить TorrServer через приложение на телефон» — два пути
   (особая запись встроенного rust-local engine + handoff на TorrServe APK).
3. Выбор TorrServer и привязка к WiFi-сетям с автоматическим переключением
   (какой сервер в какой сети) — внутри экрана TorrServer.
4. Экран TorrServer не показывается при запуске, если сервер уже выбран И
   достижим (или локальный движок работает).

Решения владельца 2026-12-26 (первый builder-check): Q1=c (гибрид мост+
нативный mDNS), Q2=c (оба пути установки), Q3=a (явная привязка SSID),
Q4=a (экран выбора без привязки), Q5=a (скрыть только если выбран И
достижим), Q6=b (Android полностью + урезанный iOS).

Решения владельца 2026-12-26 (builder-check round 2):
- R2-Q1=a: rust-local engine — особая запись источника, health из
  EngineManager; TorrServer-HTTP-слой не строим.
- R2-Q2=b: mobile backend-auth ( prerequisite ) — в этом ТЗ.
- R2-Q3=b: нативный TLS/fingerprint-модуль — в этом ТЗ.
- R2-Q4=a: ввод кредов TorrServer + secure storage — в этом ТЗ.
- R2-Q5=b: экрана настроек нет; все настройки TorrServer — в экране
  TorrServer.

## Verified Facts (2026-12-26)

- Релизы YouROK/TorrServer (latest MatriX.153): APK **нет**; Android-ассеты —
  нативные бинарники (`TorrServer-android-arm64` и т.п.); iOS —
  `TorrServer-ios-TorrServerKit.xcframework.zip` (для встраивания, вне scope).
- Официальный Android-клиент — отдельный проект **TorrServe**
  (YouROK/TorrServe; F-Droid `ru.yourok.torrserve`; GitHub-релизы,
  `TorrServe_MatriX.*.Client.apk`). OMP не распространяет чужой APK — только
  handoff-ссылка.
- Rust engine (`core/rust`, librqbit 9.1.0): HTTP API **намеренно не
  включён** (design D5); FFI — add/list/status. 8090/`/echo` не существуют.
  Форма B (managed download бинарника) по ADR-015 — только desktop; Android
  Phone — форма A (ADR-024 companion — proposed, вне scope).
- Mobile: RN 0.89 / React 19.3; внешняя зависимость только AsyncStorage;
  backend-интеграции нет (TMDB напрямую); `engine.ts` регистрирует rust-local
  engine, `network-torrserver` — зарезервирован.
- Client (web/TV): `@omp/torrserver` `DiscoveryService` +
  `BackendInstancesProvider` (ADR-033 endpoint, bearer обязателен — без
  токена провайдер no-op), `HttpCandidateProber`, `TorrServerSourceStore`,
  активный выбор. XHR-транспорт клиента `tls.fingerprint` не заполняет.
- ADR-033 bridge: opt-in `TORRSERVER_MDNS`; auth session/device token;
  10/min/аккаунт.
- ADR-018: mDNS `_torrserver._tcp` (TXT `version=`, `path=/`, `https=`);
  loopback probe 8090–8100; экземляры недоверенные; creds никогда
  автоматически; выбор только явно; creds — secure storage (ADR-016/023 D4:
  Keystore/Keychain, `secretRef`).
- Backend email-login (ADR-005) реализован (`backend/internal/auth`);
  mobile baseUrl-конфигурации нет.
- Android: SSID требует location-разрешения (API 28+); Android 14+:
  NEARBY_WIFI_DEVICES. iOS: SSID недоступен без entitlements; RN fetch не
  даёт peer-certificate (нужен нативный TLS-модуль).

## Goals

- Реальный discovery: список найденных/ручных экземпляров со статусами
  (`ok` / `auth_required` / `self_signed` / `unreachable`), выбор, удаление,
  ручной URL; нативный mDNS-провайдер + backend-мост (после mobile-auth).
- Mobile backend-auth: конфигурация baseUrl omp-server + вход (email-код
  ADR-005) → session token для BackendInstancesProvider.
- Ввод кредов TorrServer: AuthModal + platform secure storage (Keystore/
  Keychain), `secretRef` в источниках; self-signed — подтверждение
  fingerprint через нативный TLS-модуль.
- «Установить на устройство»: особая запись «Локальный движок» (health из
  EngineManager) + handoff на TorrServe APK.
- Привязка источника к SSID + авто-переключение при смене сети.
- Пропуск экрана при старте (выбран + достижим / движок healthy).
- Android — полный объём; iOS — урезанный (без SSID-привязки; нативный mDNS
  и TLS-модуль — Android-only в этом срезе, iOS помечен future).

## Non-Goals

- TorrServer-HTTP-слой поверх Rust engine (протокол /echo//stream не
  эмулируем); встраивание/распространение бинарников TorrServer или чужих APK.
- Постоянный фоновый скан; авто-подключение и авто-креды.
- iOS SSID-привязка, iOS нативный mDNS (NWBrowser), iOS xcframework-embed.
- Отдельный Settings-экран (настройки TorrServer живут в своём экране).
- TV/Tizen/webOS; Cloud TorrServer fallback (ADR-009 гейты открыты).
- QR-пейринг ADR-021 на mobile (телефон в той же LAN — прямой вход; пейринг
  остаётся путём для TV). *Моё решение; владелец может отменить.*

## Approaches (выбор владельца)

- **Discovery:** гибрид — backend-мост ADR-033 (после mobile-auth) как
  «сетевой» источник + нативный mDNS (NsdManager) как параллельный/fallback
  провайдер; ручной URL всегда. Оба за интерфейсом `DiscoveryService`
  (ранги `mdns` / `mdns-native`), дедупликация по (host, port) — ADR-018.
- **Установка:** оба пути — особая запись «Локальный движок» (EngineManager
  health, playback через rust-local) + TorrServe APK handoff (Linking).
- **Привязка:** явная («Привязать к текущей сети»), авто-переключение при
  смене SSID; без привязки — экран выбора.
- **Показ экрана:** скрыть только если активный источник задан И достижим
  (фоновая проба) или движок healthy.
- **Backend-auth:** прямой вход по email-коду (ADR-005) + baseUrl-конфиг —
  телефон в той же LAN, печатать может; QR-пейринг не нужен (моё решение).
- **Self-signed/креды:** нативный TLS-модуль для fingerprint + AuthModal +
  secure storage — в объёме (Dependency Control на этапе плана).
- **Настройки:** без Settings-shell — всё в экране TorrServer.

## Decision (требования)

### 1. Mobile backend-auth (prerequisite)

- Конфигурация baseUrl omp-server (ручной ввод; LAN-сценарий) + вход
  email-кодом (существующий backend ADR-005); session token хранится
  device-local (паттерн client). Токен — bearer для
  `GET /v1/torrserver/instances`.
- Без входа/baseUrl: мост-провайдер no-op, работают нативный mDNS и ручной
  URL (деградация без поломки).

### 2. Discovery (mobile)

- `BackendInstancesProvider` (ADR-033) при наличии session token.
- Нативный mDNS-провайдер `_torrserver._tcp` (Android NsdManager): RN-нативный
  модуль или готовая библиотека — выбор через Dependency Control (RN 0.89/
  React 19, лицензия, активность); Android 14+: NEARBY_WIFI_DEVICES.
- Ручной URL — всегда. Обновление: старт экрана, смена сети (§4), refresh.
  Без постоянного сканирования.
- Проверка: `HttpCandidateProber` (`/echo`, `/settings`); статусы `ok` /
  `auth_required` / `self_signed` / `unreachable`.
- Security (ADR-018): creds не автоматически; self-signed — только после
  явного подтверждения fingerprint (нативный TLS-модуль даёт
  peer-certificate; fingerprint хранится в источнике); выбор только явно.

### 3. Креды и secure storage

- AuthModal («нужен ключ») — рабочий ввод basic-кредов; хранение — platform
  secure storage (Android Keystore / iOS Keychain; библиотека через Dependency
  Control), в источниках только `secretRef`; creds никогда не уходят на хосты
  кроме явно выбранного источника.

### 4. Привязка к WiFi и авто-переключение

- В экране TorrServer (секция источника): «Привязать к текущей сети (SSID)»;
  mapping `SSID → sourceId` в device-local store (SSID — не секрет).
- Смена сети (Android): нативный WiFi-листенер/current-SSID (библиотека или
  модуль — Dependency Control); location-разрешение с объяснением в UX.
- При смене SSID: привязка есть и достижима → авто-переключение активного
  источника (единственное авто-действие); привязка есть, но недоступна, или
  привязки нет → экран TorrServer (выбор).
- iOS: без SSID-привязки; активный источник глобален.

### 5. «Установить на устройство»

- **Локальный движок:** тумблер/кнопка включает rust-local engine (уже в
  `engine.ts`); в списке источников — особая запись «Локальный движок»
  (ранг `local`), health — из EngineManager (не `/echo`); playback через
  rust-local; TorrServer-протокол не эмулируется. Предупреждение о ресурсах
  (ADR-018 §12).
- **TorrServe APK:** кнопка handoff — Linking на официальные релизы
  (YouROK/TorrServe releases / F-Droid); OMP не скачивает APK. После
  установки TorrServe — подключение discovery/manual.

### 6. Показ экрана TorrServer при старте

- Активный источник задан И достижим (фоновая `/echo`-проба, не блокирует
  первый кадр) ИЛИ локальный движок enabled+healthy → Home; при провале
  пробы → экран TorrServer. Иначе → экран. Экран всегда доступен из
  HomeScreen (вкладка/путь — builder).

### 7. Экран TorrServer (объём UI)

- Список источников: статусы, ранги, выбор активного, удаление, ручной URL;
  секция привязки («Привязать к текущей сети», список привязок); тумблер
  локального движка; кнопка TorrServe handoff; секция backend (baseUrl +
  вход, если не аутентифицирован); AuthModal для `auth_required`;
  подтверждение fingerprint для `self_signed`. Update-modal (существующий)
  не трогаем. i18n ru/en parity.

### 8. Persistence

- `torrserverSources` (формат `@omp/torrserver`), активный sourceId
  (паттерн `omp.torrserver.active.v1`), `omp.torrserver.network-bindings.v1`
  (`{ [ssid]: sourceId }`), backend baseUrl/session, состояние движка.
  Secrets — только secure storage.

## Что остаётся builder'у (plan-level)

- Выбор нативных зависимостей: mDNS (NsdManager), WiFi-listener, secure
  storage (Keystore/Keychain), TLS/fingerprint — Dependency Control + spike
  на S21 (adb доступен).
- UX-поток разрешений (location, nearby devices).
- Тайминги probe/refresh, дебаунс смены сети; ранг/ID локальной записи.
- Точный путь навигации к экрану TorrServer из Home.

## Risks

- 4 новые нативные зависимости (mDNS, WiFi, secure storage, TLS) на RN
  0.89/React 19 — главный риск; митигация: Dependency Control, spike,
  fallback-деградация (ручной URL работает всегда).
- SSID location-разрешение: отказ → привязки недоступны, ручной выбор.
- Мост требует вход + self-hosted в той же LAN с `TORRSERVER_MDNS=on`.
- Авто-переключение — единственное авто-действие; остальное вручную (ADR-018).
- объём срезa большой (auth + discovery + креды + TLS + привязка) — план
  должен разбить на фазы с независимой проверяемостью.

## Related Documents

- ADR-005 (Email auth), ADR-015 (Integration Mode), ADR-016 (Device User
  Data), ADR-018 (Discovery and Local Engine), ADR-023 (Mobile), ADR-033
  (LAN Discovery Bridge), ADR-004/009 (Cloud — вне scope).
- `apps/client/src/services/torrserverDiscovery.ts` (образец wiring),
  `modules/torrserver` (DiscoveryService, providers, store, transport),
  `apps/mobile/src/app/engine.ts`, `apps/mobile/src/ui/TorrServerScreen.tsx`,
  `backend/internal/auth` (email-login), Penpot «TorrServer / Mobile».