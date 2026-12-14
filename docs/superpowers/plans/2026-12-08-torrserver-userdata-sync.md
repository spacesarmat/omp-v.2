# TorrServer Integration + Device User Data + Sync — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended for multi-phase work) or superpowers:executing-plans (for single-phase work). Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Подключить OMP к TorrServer в двух режимах — на самом устройстве (desktop/mobile) и по сети (LAN/Cloud), с автоматическим поиском запущенных экземпляров; на TV TorrServer не устанавливается. Хранить пользовательские данные (профили и семейный экран, история, позиция просмотра, watchlist, библиотека торрентов и др.) в локальной базе на устройстве и синхронизировать их между устройствами одного аккаунта; TV и Android TV сопрягаются с телефоном/десктопом по QR. Встраивание GPL-кода — только после отдельного юридического решения.

**Architecture:** TorrServer подключается по HTTP API; экземпляр может работать на самом устройстве (loopback) или в сети (LAN/Cloud). На Tizen/webOS/Android TV TorrServer не устанавливается — TV работает только с сетевым экземпляром. Обнаружение — mDNS `_torrserver._tcp` там, где есть нативный доступ к сети (desktop/mobile/Android TV), на Tizen/webOS — нативный мост, иначе ручной URL/QR. TV-пейринг — backend device-code flow по QR: телефон/десктоп подтверждает устройство, TV получает revocable device token и запускает sync. Клиент хранит пользовательские данные локально в IndexedDB за интерфейсом `UserDataStore` (SQLite — возможное расширение для кэша, не для синхронизируемых данных в v1). Синхронизация — server-authoritative: локальная outbox-очередь, push операций с идемпотентными `opId`, pull по монотонному `seq` аккаунта, LWW на сервере, tombstones; WebSocket — только уведомление «есть изменения». Синхронизируются профили, прогресс, история, watchlist и библиотека торрентов (канонический ключ — infohash); URL/креды TorrServer и привязки к конкретному источнику остаются на устройстве. Backend — Go-домен `userdata` + `pairing` в монолите.

**Tech Stack:** TypeScript, Preact, IndexedDB (тонкая обёртка, без тяжёлых ORM), Go 1.27, PostgreSQL, Redis (rate limit/кэш), OpenAPI 3.1, JSON Schema, vitest, `fake-indexeddb`, testcontainers.

**Spec:** `docs/knowledge/07-Integrations/TorrServer Integration.md`, `docs/knowledge/11-ADR/ADR-015..021`, `docs/knowledge/06-Backend/User Data and Sync.md` (создаются в Phase 0). До их появления спецификацией считается этот документ.

## Утверждённые допущения (проверить владельцем)

1. TorrServer поддерживается в двух режимах: **на устройстве** (loopback, `127.0.0.1:8090`) и **в сети** (LAN/Cloud). На Tizen/webOS TorrServer не устанавливается; TV и Android TV подключаются только к сетевому экземпляру.
2. На устройстве допустимы три формы, выбор фиксируется ADR: (a) пользователь установил TorrServer сам, OMP подключается к loopback; (b) OMP управляет загрузкой/запуском официального релиза (managed install); (c) встроенная библиотека (iOS XCFramework, Android-аналог) — только после юридического решения по GPL.
3. Обнаружение экземпляров — mDNS `_torrserver._tcp` (Bonjour) на платформах с нативным сетевым доступом. Android TV — `NsdManager`; Tizen/webOS — нативный mDNS/SSDP-мост, если доступен, иначе QR-пейринг с телефоном/десктопом или список источников из аккаунта.
4. Локальная БД — IndexedDB на всех платформах в v1; SQLite рассматривается позже и только для кэша каталога/метаданных.
5. Синхронизация — server-authoritative LWW + outbox + cursor, без CRDT.
6. Синхронизируются пользовательские данные, включая метаданные торрентов и профили; учётные данные TorrServer и привязки `sourceId → infohash` остаются на устройстве. URL источников по умолчанию также не синхронизируются (синхронизация URL — открытое решение); пароли — никогда.
7. Профили пользователей — в v1: создаваемые взрослые/детские профили + встроенный **семейный экран**. Семейный экран — агрегат (read-only) данных личных профилей с `familyVisible=true`; отдельного общего хранилища нет. Активный профиль — per-device и не синхронизируется.
8. Библиотека торрентов синхронизируется по каноническому `infohash`: одинаковый infohash — одна запись с несколькими source-ссылками; разные торренты для одного фильма/эпизода разрешены с предупреждением и выбором предпочтительного.
9. PIN/родительский контроль — опционально; если включён, синхронизируется только хеш PIN, не сам PIN.
10. Телевизоры (Tizen/webOS/Android TV) и Android-приставки сопрягаются с телефоном/десктопом по QR: ТВ показывает QR, телефон/десктоп подтверждает, backend связывает устройство с аккаунтом и синхронизирует профили/данные; источник TorrServer можно передать в пейринге без пароля.

## Установленные факты по TorrServer (2026-12-08)

- Лицензия **GPL-3.0**. Это ключевое ограничение интеграции.
- Последний релиз: `MatriX.152` (2026-11-27), Go, репозиторий `YouROK/TorrServer`.
- Бинарники: Windows amd64/386, macOS amd64/arm64, Linux (amd64/arm64/arm7/arm5/386/mips/riscv64), FreeBSD, Android (arm64/arm7/amd64/386), Docker `ghcr.io/yourok/torrserver`, iOS — `TorrServer-ios-TorrServerKit.xcframework.zip`.
- iOS: сервер нельзя запускать как subprocess, только in-process через XCFramework; **минимальная iOS 18.0**; статическая линковка делает приложение derivative work GPL-3.0; App Store Guideline 5.2.3 — риск отклонения BitTorrent-клиента.
- Android: запуск внешнего бинарника из data-каталога ограничен современными версиями Android; официального APK нет; готовой embeddable-библиотеки (AAR) в upstream нет — только сборка бинарника.
- Tizen/webOS: запуск локального серверного процесса невозможен; TorrServer на TV не устанавливается.
- Обнаружение: TorrServer рекламирует mDNS-сервис `_torrserver._tcp` (плюс `_http._tcp` и `_https._tcp` при TLS), TXT: `version=`, `path=/`, `https=<port>`; включается настройкой `EnableBonjour`. Loopback-интерфейсы из анонса исключаются, поэтому встроенный loopback-экземпляр по mDNS не виден.
- Embedded-режим (gomobile kit): `StartServer(port, dataDir)` слушает только `127.0.0.1`, ставит `settings.Embedded=true`; готовый kit поставляется только для iOS, Android-аналог нужно собирать отдельно.
- Порт по умолчанию 8090. HTTP Basic auth опционален (`--httpauth`, `accs.db`). TLS опционален, по умолчанию self-signed.
- API: Swagger 2.0 в `/swagger/index.html`, basePath `/`. Ключевые пути: `GET /echo`, `POST /settings` (get/set/def), `POST /torrents` (add/get/set/rem/list/drop/wipe), `POST /torrent/upload`, `GET /stat`, `GET /stream` (link/index/play/m3u/stat/save/title/poster/category), `GET /play/{hash}/{id}`, `POST /viewed` (set/rem/list, поля `hash`, `file_index`, `timecode`), `GET /subs/{hash}/{id}`, `GET /playlist`, `GET /gst/{hash}/master.m3u8`, `POST /cache`, `GET /storage/settings`, `POST /ssl/*`.
- Важно: `/stream` и `/play/{hash}/{id}` в Swagger объявлены **без** Basic auth, `/torrents` и `/viewed` — с Basic. Это влияет на модель доверия в LAN.
- TorrServer сам хранит timecode просмотра (`/viewed`), но это состояние конкретного сервера, не аккаунта OMP; источником истины для resume остаётся OMP.

## Platform Matrix

| Платформа | На устройстве | Сеть | Обнаружение | QR-пейринг | Локальная БД | Синхронизация |
|---|---|---|---|---|---|---|
| Windows/macOS | да: sidecar/managed или установленный пользователем (loopback) | LAN/Cloud | mDNS + loopback + ручной URL | сканирует QR с ТВ | IndexedDB (WebView) | да |
| Android Phone | да только при наличии engine (AAR/exec spike), иначе нет | LAN/Cloud | mDNS (NsdManager) + ручной URL | сканирует QR с ТВ | IndexedDB (WebView) | да |
| Android TV | **нет** | LAN/Cloud | mDNS (NsdManager) + ручной URL + QR/cloud | показывает QR, подтверждает телефон | IndexedDB | да |
| iOS | да: XCFramework, iOS 18+, только после решения по GPL | LAN/Cloud | mDNS (NWBrowser) + ручной URL | сканирует QR с ТВ | IndexedDB (WKWebView) | да |
| Tizen 4+ | **нет** | только LAN/Cloud | нативный mDNS/SSDP-мост, иначе QR/cloud/ручной URL | показывает QR, подтверждает телефон | IndexedDB | да (малый объём) |
| webOS 4+ | **нет** | только LAN/Cloud | нативный mDNS/SSDP-мост, иначе QR/cloud/ручной URL | показывает QR, подтверждает телефон | IndexedDB | да |

Не поддерживается в v1: установка TorrServer на любом TV (Android TV, Tizen, webOS); фоновый сервер в мобильном приложении без явного решения; mDNS-обнаружение **напрямую из браузерного контекста** Tizen/webOS (нужен нативный мост или QR/cloud).

## On-device TorrServer (desktop/mobile, не TV)

Три формы, выбор — ADR-015:

- **A. Установлен пользователем.** OMP подключается к `127.0.0.1:8090`. OMP не распространяет бинарник — минимальный GPL-риск. Нужен онбординг: ссылка на официальные релизы, инструкция, проверка `/echo`.
- **B. Managed install.** OMP скачивает официальный релиз, проверяет SHA-256 (и подпись, если есть), распаковывает в app data, запускает как sidecar (Tauri sidecar), следит за процессом и обновляет по закреплённой версии. Юридически: выяснить, считается ли это conveyance GPL-кода; источник — только официальный GitHub/ghcr.
- **C. Встроенная библиотека.** iOS: `TorrServerKit.xcframework`, iOS 18+, статическая линковка → приложение derivative work GPL-3.0, риск App Store 5.2.3. Android: готового AAR нет — нужен spike (gomobile/форк) и юридическое решение. Только после ADR.

Жизненный цикл локального экземпляра:
- порт: 8090; если занят — 8091..8100 с проверкой bind; слушать только `127.0.0.1`;
- dataDir: app data (например, `<appdata>/torrserver`), лимит кэша, очистка при удалении;
- запуск по требованию (перед playback) или вручную; остановка при выходе; на mobile — без фонового режима без разрешения ОС;
- health: `GET /echo` + версия; restart с backoff; crash handling;
- обновления: закреплённая версия, checksum, rollback;
- если на loopback уже есть экземпляр — второй не запускать, подключиться к существующему;
- лицензия: показывать GPL-3.0 notice и ссылку на источник, если OMP распространяет бинарник;
- ресурсы: предупреждение о CPU/RAM/батарее/трафике; ограничение одновременных раздач.

## Discovery (mDNS + fallback)

- Сервис `_torrserver._tcp`; TXT: `version=`, `path=/`, `https=<port>`. Браузеры: Rust `mdns-sd` (desktop), Android `NsdManager`, iOS `NWBrowser`/`NetService`.
- Источники кандидатов: loopback probe `127.0.0.1:8090`, mDNS, ручной URL; дедупликация по `(host, port)` и имени экземпляра; приоритет: loopback → LAN → Cloud.
- Проверка кандидата: `GET /echo`, `POST /settings {action:get}` (учёт auth), проверка TLS; статусы: `ok`, `auth_required`, `self_signed`, `unreachable`.
- Обновление списка: при старте, смене сети, ручном refresh; TTL/expiry; без постоянного сканирования (батарея).
- TV: mDNS из браузерного контекста Tizen/webOS недоступен. Варианты: нативный mDNS/SSDP-мост (Android TV — `NsdManager`; Tizen — native DNSSD; webOS — Luna/SSDP, если сервис доступен), QR-пейринг с телефоном/десктопом, список источников из аккаунта, ручной URL. Пароль вводится на TV и не передаётся в QR.
- Опционально: subnet probe только desktop/mobile и Android TV, opt-in, порт 8090, таймаут, не по умолчанию; для Tizen/webOS — только через нативный HTTP-мост.
- Безопасность: найденные экземпляры недоверенные; не отправлять креды автоматически; self-signed TLS — только по подтверждению fingerprint; автоподключение без действия пользователя запрещено.

### Варианты поиска TorrServer на TV

- **A. Нативный mDNS/SSDP-мост (лучший UX).** Android TV: `NsdManager` + `MulticastLock`; Tizen: native DNSSD API в сервисном приложении; webOS: Luna-сервис/SSDP, если доступен. Требует нативного модуля и проверки на конкретных прошивках.
- **B. QR-пейринг с телефоном/десктопом (рекомендуемый fallback для Tizen/webOS).** Телефон уже нашёл сервер по mDNS; при пейринге передаёт URL на TV (без пароля). TV сохраняет источник и просит пароль, если нужно.
- **C. Список источников из аккаунта.** Телефон/десктоп сохраняет URL в аккаунт (опционально, без секретов); TV забирает список после входа. Не требует mDNS, но раскрывает топологию сети.
- **D. Subnet probe с TV.** HTTP-запросы на `:8090`; в браузере Tizen/webOS мешают CORS/TLS, поэтому только через нативный HTTP-мост; не по умолчанию.
- **E. Ручной URL.** Всегда доступен как последний fallback; на TV вводится пультом.

## QR-пейринг TV ↔ телефон/десктоп

Назначение: связать TV/Android TV с аккаунтом и синхронизацией, не вводя пароль пультом; опционально передать URL TorrServer и выбрать профиль.

### Варианты

- **A. Backend-mediated device code (выбрано).** TV показывает QR с одноразовым `pairingId`; телефон/десктоп сканирует, подтверждает, backend связывает устройство с аккаунтом и выдаёт device token. Работает через интернет, не требует, чтобы телефон и TV были в одной сети.
- **B. Прямой LAN-пейринг.** TV поднимает эфемерный HTTP/WebSocket, телефон отправляет данные напрямую. Плюс: без backend. Минусы: TLS/CORS, NAT, discovery, сложнее безопасность; только как fallback для локального сценария.
- **C. QR только с URL источника.** Телефон кодирует URL TorrServer; TV сохраняет источник, но аккаунт/профили не синхронизируются. Просто, но не решает задачу синхронизации.
- **D. Ручной код.** TV показывает 6–8-значный код, пользователь вводит его на телефоне/десктопе. Fallback, если камера/QR недоступны.

### Поток A (детально)

1. TV: `POST /v1/pairing/start` с `deviceName`, `platform`, `appVersion` → `{ pairingId, userCode, pollSecret, expiresAt, qrPayload }`; `pollSecret` возвращается только TV и нигде больше не показывается.
2. TV показывает QR `omp://pair?v=1&id=<pairingId>&code=<userCode>&api=<host>`; секретов в QR нет, `pollSecret` в QR не входит.
3. Телефон/десктоп (авторизован) сканирует QR, показывает устройство и профиль, вызывает `POST /v1/pairing/approve` с `{ pairingId, profileId, sourceUrl? }`.
4. Backend проверяет TTL/статус, привязывает `deviceId` к аккаунту, выдаёт короткоживущий device token; TV получает его через `GET /v1/pairing/{pairingId}` с TV-only `pollSecret` (polling 1–2 с).
5. TV сохраняет сессию, запускает sync, добавляет `sourceUrl` как кандидат (без пароля) и просит пароль при необходимости.
6. Пользователь может отозвать устройство в настройках аккаунта.

Правила безопасности:

- TTL 2–5 минут, одноразовый `pairingId`, rate limit на start/approve, блокировка после N неудач.
- TV-only `pollSecret`: backend генерирует его при `pairing/start` и отдаёт только TV; в QR его нет; polling без `pollSecret` (или с неверным) → 404, без раскрытия факта существования пейринга. Секрет остаётся валиден весь срок жизни пейринга, включая терминальные состояния: polling с валидным секретом возвращает текущий статус (`pending|approved|expired|cancelled`), для `expired`/`cancelled` — только статус, без токена. После `approved` device token выдаётся идемпотентно (повторный polling с тем же секретом возвращает тот же токен — потерянный ответ восстанавливается повторным polling); секрет инвалидируется через grace-период после `approved` (например, 60 с), после чего polling → 404 и TV предлагает повторный пейринг.
- В QR нет пароля, токена сессии или URL с credentials; `sourceUrl` передаётся только после подтверждения на телефоне.
- Показывать на телефоне имя/платформу TV и запрашивать явное подтверждение.
- Device token — отдельный, revocable; не переиспользовать refresh token пользователя.
- Если backend недоступен: ручной URL + локальный вход невозможен; предложить LAN-пейринг (B) как fallback, если включён.
- Не логировать `pairingId`/`userCode` вместе с accountId; аудит привязки/отзыва.

## Alternatives Considered (для ADR)

### Режим TorrServer

- **A. Только сеть (пользователь ставит сам).** OMP не распространяет GPL-бинарник; минимум юридических обязанностей. Минус: нет «всё в одном» на iOS/Android.
- **B. Сеть + managed install на desktop/mobile (выбрано как направление).** OMP скачивает официальный релиз, проверяет checksum и запускает sidecar; пользователь может указать и внешний экземпляр. Минус: обязательства GPL при conveyance и поддержка жизненного цикла процесса.
- **C. Встроенная библиотека (iOS XCFramework / Android AAR).** Максимальный UX, но derivative work GPL-3.0, iOS 18+, App Store 5.2.3 и отсутствие готового Android AAR. Отклонено для v1, допускается только после ADR и юридического заключения.
- **D. OMP Cloud-прокси.** Единый серверный TorrServer для всех; снимает установку, но добавляет расходы, злоупотребления и вопросы распространения контента. Не в v1.

### Локальная БД

- **A. IndexedDB везде (выбрано для v1).** Одна реализация, работает на TV/mobile/desktop, данных немного. Минусы: квоты и вытеснение, слабые запросы, нет шифрования at-rest, очистка при сбросе WebView.
- **B. SQLite через нативные мосты (Tauri plugin-sql, Room, GRDB) + IndexedDB на TV.** Долговечнее, транзакции, большие объёмы. Минусы: 3+ реализации, миграции в каждом, TV-ветка всё равно отдельная.
- **C. Гибрид: IndexedDB для синхронизируемых данных, SQLite для кэша каталога/оффлайн-метаданных на desktop/mobile.** Рекомендуемое направление после v1.
- **D. Только сервер + минимальный кэш.** Отклонено: требование «БД на устройстве» и оффлайн-просмотр истории.

### Синхронизация

- **A. Server-authoritative LWW + outbox + cursor pull (выбрано).** Просто, детерминированно, переживает оффлайн, одинаково работает на TV. Минусы: возможна потеря «параллельной» правки, нужны tombstones и полный resync при разрыве курсора.
- **B. Event log / op-based (append-only `user_events`).** Аудит и гибкий merge; сложнее компакция и реконсиляция.
- **C. CRDT (Automerge/Yjs).** Лучший merge при одновременном редактировании, но тяжёлый WASM и память — плохо для Tizen 4.
- **D. P2P (LAN/WebRTC).** Отклонено: NAT, авторизация, нет эффекта при разных сетях.

### Синхронизируемые данные

Обязательные: профили (`profiles`), позиция просмотра (`progress`), история (`history`), watchlist, библиотека торрентов (`torrents`) и связи торрент↔медиа (`torrentMediaLinks`).
Кандидаты в тот же протокол: избранное, оценки, пользовательские списки, playback-настройки (аудио/субтитры/качество/скорость), «просмотрено» по эпизодам, поисковая история (опционально, с приватностью).
Не синхронизируются: URL и Basic-креды TorrServer, TLS-fingerprint, `sourceId`/доступность/fileIndex на конкретном сервере (`torrentSources`), magnet-ссылки и трекеры (по умолчанию), `activeProfileId`, кэши каталога и картинок, outbox, курсор синхронизации.

### Профили

- **A. Один профиль на аккаунт.** Просто, но не решает задачу «Папа/Мама/Дети» — отклонено.
- **B. Локальные профили без синхронизации.** Дешево, но на новом устройстве профили и данные теряются — отклонено.
- **C. Синхронизируемые личные профили + семейный экран-агрегат (выбрано).** Личные данные остаются раздельными; семейный экран показывает сводку по профилям с `familyVisible=true` и не хранит собственных записей.
- **D. Отдельный общий профиль-хранилище.** Общий watchlist/история как отдельные данные; просто, но не даёт семейной сводки и дублирует прогресс — отклонено для v1.

## Data Model

### Синхронизируемые сущности (логическая модель)

```
profiles   key: profileId (uuid; FAMILY_PROFILE_ID — виртуальный семейный экран)
           fields: name, kind(adult|kids|family), avatar, maturityRating,
                   familyVisible, pinHash?, dataEpoch, progressHistoryWiped?,
                   createdAt, deleted, seq

progress   key: (profileId, mediaType, tmdbId, season, episode)
           fields: positionMs, durationMs, completed, updatedAt(serverSeq),
                   dataEpoch(write-epoch)
history    key: eventId (uuid)
           fields: profileId, mediaType, tmdbId, season, episode, positionMs,
                   durationMs, completed, startedAt, endedAt, deviceId,
                   dataEpoch(write-epoch)
watchlist  key: (profileId, mediaType, tmdbId)
           fields: addedAt, deleted(bool), updatedAt(serverSeq)
favorites  key: (profileId, mediaType, tmdbId)   fields: addedAt, deleted
ratings    key: (profileId, mediaType, tmdbId)   fields: value(1..10), deleted
lists      key: listId (uuid)                    fields: profileId, name, createdAt, deleted
listItems  key: (listId, mediaType, tmdbId)      fields: addedAt, deleted
prefs      key: (profileId, key)                 fields: valueJson, deleted

torrents   key: infohash (канонический lowercase hex)
           fields: title, sizeBytes, category, addedAt, lastUsedAt,
                   metadataConflict, deleted, seq
torrentMediaLinks key: (infohash, mediaType, tmdbId, season, episode)
           fields: fileIndex, preferred, addedAt, deleted, seq
```

`mediaType ∈ {movie, tv}`; `episode = 0` для фильмов; `season = 0` для фильмов. `tmdbId` — единственный идентификатор медиа (решение «только TMDB»). `FAMILY_PROFILE_ID = "00000000-0000-0000-0000-000000000001"` — зарезервированный UUID **виртуального семейного экрана**: он не хранит `progress/history/watchlist`, а агрегирует данные личных профилей с `familyVisible=true`. `torrents` — библиотека уровня аккаунта, общая для профилей; `torrentMediaLinks` связывает торрент с медиа и не привязан к профилю (предпочтение — общее; per-profile preference — открытое решение).

### Устройство (IndexedDB, база `omp-userdata`)

Stores: `meta`, `profiles`, `progress`, `history`, `watchlist`, `favorites`, `ratings`, `lists`, `listItems`, `prefs`, `torrents`, `torrentMediaLinks`, `outbox`, `syncState`, `torrserverSources`, `torrentSources`, `imageCache`.

- `meta`: `{ key: "schemaVersion" | "accountId" | "deviceId" | "activeProfileId" | "localOrder", value }`; `localOrder` - монотонный локальный счётчик устройства (инкремент при каждой постановке op'а в outbox и при каждой локальной записи progress/history); граница pull'а - значение счётчика на момент его начала (ordering без зависимости от системных часов).
- `profiles`: синхронизируемая копия профилей; `activeProfileId` хранится только в `meta` и не синхронизируется. `progressHistoryWiped` - серверный маркер зачистки при удалении профиля: хранится на сервере на записи профиля и может быть повторно доставлен последующим pull/bootstrap, поэтому устройство применяет каждую зачистку один раз: локально запоминает на профиль последнюю применённую эпоху удаления (`lastAppliedWipeEpoch`, хранится в `syncState.appliedWipeEpochs`) и применяет зачистку только если `dataEpoch` доставленного профиля новее; зачистка (применяемая после разрешения удерживаемых op'ов, правило 16 spec) удаляет только устаревшие локальные записи, существовавшие до доставки wipe-маркера: локальные записи progress/history несут epoch профиля, под которым записаны (локальная запись - текущий известный epoch; запись, доставленная pull/bootstrap, - её write-epoch `dataEpoch`, сохранённый сервером при коммите op'а и доставленный в changes/snapshot), поэтому зачистка для восстановленного профиля с epoch E удаляет записи с epoch < E и сохраняет записи с epoch >= E, включая записанные pull'ом в период отсрочки зачистки и доставленные в том же bootstrap-снапшоте. Запись, сделанная до подтверждения оффлайн-созданного профиля, write-epoch не несёт (epoch ещё неизвестен) и при подтверждении создания штампуетсся доставленным epoch вместе со своим op'ом; placeholder-записи progress/history, созданные до привязки аккаунта, при маппинге на существующий профиль штампуются epoch этого профиля вместе со своими retained op'ами, причём штамп проставляется до применения wipe-маркера профиля - тогда зачистка (< E / >= E) классифицирует эти записи (epoch >= E, сохраняются); при явном выборе пользователя (правило 16 spec): «отбросить» - удаляется удерживаемый op и его локальная запись, но только если запись по entityKey всё ещё содержит версию op'а (не перезаписана более свежей серверной версией, доставленной pull'ом); если запись перезаписана - удаляется только op, а более свежая запись сохраняется; «сохранить» - запись штампуетсся epoch E восстановленного профиля и зачисткой для E сохраняется. Устройство, применившее зачистку, считает удаление профиля обнаруженным (правило 16 spec).
- `outbox`: `{ opId, entity, entityKey, fields, deleted, intent?, revive?, baseSeq?, profileDataEpoch?, queueOrder, clientTime, attempts, nextAttemptAt }`; `intent`/`revive`/`baseSeq` сохраняются для revival-операций (правила revive ниже), `profileDataEpoch` - `dataEpoch` профиля, известный устройству на момент постановки op'а в outbox (progress/history: обязательно, правило 2 ниже). Если `dataEpoch` профиля ещё неизвестен (профиль создан оффлайн и создание не подтверждено сервером), progress/history op'и удерживаются в outbox и не пушатся; после подтверждения создания профиля и доставки `dataEpoch` через pull/bootstrap удерживаемые op'ы штампуются текущим epoch и пушатся, если удаление профиля не обнаружено (правило 16 spec).
- `syncState`: `{ accountId, cursor, lastSyncAt, fullResyncRequired, recoveryBoundaries, appliedWipeEpochs }`; обе карты device-local, ключ - `profileId`. `recoveryBoundaries[profileId]` - значение монотонного счётчика `localOrder` (см. `meta`) на момент начала pull, доставившего tombstone профиля (фиксируется в момент доставки tombstone; это и есть «первый pull» правила 2, а не первая синхронизация устройства): cleanup по этой границе отличает op'и, записанные до неё (queueOrder <= граница; могут удаляться при подтверждённом tombstone), от op'ов, записанных после её начала (queueOrder > граница; остаются в outbox до явного выбора пользователя сохранить/отбросить, правило 2); сравнение по счётчику, а не по часам - устойчиво к сдвигу системных часов; граница персистентна, переживает перезапуск приложения и сбрасывается после разрешения восстановления. `appliedWipeEpochs[profileId]` - последняя применённая эпоха зачистки wipe-маркера (см. `profiles` выше); зачистка применяется только если `dataEpoch` доставленного профиля больше `appliedWipeEpochs[profileId]`, иначе пропускается.
- `torrserverSources` (device-local): `{ sourceId, kind: "local"|"lan"|"cloud", instanceName, baseUrl, discovery: "manual"|"mdns"|"loopback", version, basicUser, secretRef, tlsFingerprint, lastSeenAt, label }`. Сам пароль — в Keychain/Keystore, не в IndexedDB. URL-адреса по умолчанию не синхронизируются (открытое решение); пароли — никогда.
- `torrents`: синхронизируемая библиотека; `infohash` — первичный ключ, `metadataConflict` выставляется сервером при расхождении метаданных.
- `torrentMediaLinks`: синхронизируемая связь `infohash ↔ media`; индекс по `(mediaType, tmdbId, season, episode)`.
- `torrentSources` (device-local): `{ sourceId, infohash, fileIndex, availability: "present"|"missing"|"unknown", lastSeenAt }` — какие торренты реально есть на конкретном TorrServer. Не синхронизируется, потому что sourceId и доступность локальны.
- `imageCache`: только постеры/кадры с TTL и лимитом байт (см. отдельный план каталога).

Индексы: `history.byStartedAt`, `progress.byUpdated`, `outbox.byNextAttempt`, `watchlist.byAddedAt`, `profiles.byName`, `torrents.byAddedAt`, `torrentMediaLinks.byMedia`.

Миграции: версионирование `onupgradeneeded`, шаги `v1→v2…` только additive, старые данные не удаляются без явной миграции; при несовместимости — экспорт и пересоздание (описано в docs).

### Backend (PostgreSQL)

```
profiles(account_id uuid, profile_id uuid, name text, kind text, avatar text,
         maturity_rating text, family_visible bool not null default true,
         pin_hash text null, data_epoch bigint not null default 1,
         progress_history_wiped bool not null default false,
         created_at timestamptz,
         deleted bool, seq bigint, primary key(account_id, profile_id),
         unique index profiles_name_unique on (account_id, lower(name)) where deleted = false)
user_progress(id uuid pk, account_id uuid, profile_id uuid not null, media_type text,
              tmdb_id int, season int, episode int, position_ms bigint, duration_ms bigint,
              completed bool, data_epoch bigint not null default 1, seq bigint, updated_at timestamptz,
              unique(account_id, profile_id, media_type, tmdb_id, season, episode))
user_history(id uuid pk, account_id uuid, profile_id uuid not null, media_type text, tmdb_id int,
             season int, episode int, position_ms bigint, duration_ms bigint, completed bool,
             started_at timestamptz, ended_at timestamptz, device_id text,
             seq bigint, data_epoch bigint not null default 1, unique(account_id, id))
user_watchlist(... same key ..., added_at, deleted bool, seq bigint)
user_favorites / user_ratings / user_lists / user_list_items / user_prefs
torrents(account_id uuid, infohash text, title text, size_bytes bigint, category text,
         metadata_conflict bool, added_at timestamptz, last_used_at timestamptz,
         deleted bool, seq bigint, primary key(account_id, infohash))
torrent_media_links(account_id uuid, infohash text, media_type text, tmdb_id int,
                    season int, episode int, file_index int, preferred bool,
                    added_at timestamptz, deleted bool, seq bigint,
                    primary key(account_id, infohash, media_type, tmdb_id, season, episode),
                    foreign key(account_id, infohash) references torrents(account_id, infohash))
sync_seq(account_id uuid pk, last_seq bigint not null default 0)
sync_ops(account_id uuid, op_id uuid, applied_seq bigint, created_at, primary key(account_id, op_id))
devices(id uuid pk, account_id uuid, name text, platform text, last_seen_at timestamptz)
device_tokens(id uuid pk, device_id uuid not null fk devices(id), token_hash text not null,
              token_enc bytea null, status text not null default 'active',
              created_at timestamptz, revoked_at timestamptz null)
device_pairings(pairing_id uuid pk, user_code text, device_name text, platform text,
                app_version text, account_id uuid null, profile_id uuid null,
                source_url text null, status text, expires_at timestamptz,
                poll_secret_hash text not null, poll_secret_expires_at timestamptz null,
                device_token_id uuid null fk device_tokens(id),
                approved_at timestamptz, created_at timestamptz,
                unique index device_pairings_code on (user_code) where status = 'pending')
```

Состояние пейринга персистентно в БД и переживает рестарт backend: `pairing/start` генерирует `pollSecret` криптографически стойким генератором случайных чисел (CSPRNG) с энтропией не менее 256 бит, хранит только его хэш (`poll_secret_hash`; проверка constant-time) и отдаёт plaintext только TV один раз. При `approve` создаются строки `devices` и `device_tokens`; значение токена хранится в форме, позволяющей повторную выдачу в grace-период (`token_enc`, шифрование at-rest), плюс `token_hash` для проверки; `poll_secret_expires_at = approved_at + grace-период` (например, 60 с). Повторный polling с валидным секретом до истечения срока возвращает тот же токен (идемпотентная выдача); после истечения или отзыва — 404. `DELETE /v1/devices/{deviceId}` отзывает токен через ссылку `devices → device_tokens` (`status='revoked'`, `revoked_at`).

`seq` выдаётся в транзакции через `UPDATE sync_seq SET last_seq = last_seq + 1 RETURNING last_seq`. Индексы `(account_id, seq)` на каждой синхронизируемой таблице. Tombstones (`deleted=true`): профили и их каскадные данные - 30 дней, остальные сущности - 90 дней, затем purge job. `FAMILY_PROFILE_ID` - виртуальный семейный экран; в пользовательских таблицах `profile_id` - `not null` и указывает только на личные профили. Legacy-данные мигрируют в первый личный профиль (при необходимости создаётся «Мой профиль»).

## Профили пользователей

- **Семейный экран** — виртуальный, `FAMILY_PROFILE_ID`, `kind=family`. Не хранит `progress/history/watchlist`; агрегирует данные личных профилей с `familyVisible=true`. Доступен только взрослым профилям (детский профиль не может переключиться на семейный экран).
- **Библиотека торрентов** — общая для аккаунта и всех профилей; профили разделяют прогресс, историю, watchlist, избранное, оценки, списки и настройки. Изоляция библиотеки по профилям — отдельное решение, не в v1.
- **Личные профили** — создаются пользователем: `name` (1–40 символов, trim), `kind=adult|kids`, опционально аватар и `maturityRating`. Лимит — 8 личных профилей на аккаунт; семейный экран не считается личным.
- **Уникальность имени** — case-insensitive среди неудалённых профилей; клиент проверяет локально, сервер дополнительно unique-индексом. Конфликт → `rejected` с кодом `PROFILE_NAME_TAKEN`.
- **Дети** — `kind=kids` + `maturityRating` + UI-фильтр. PIN опционален: синхронизируется только `pinHash` (Argon2id, соль на аккаунт), проверка возможна офлайн по локальному хешу; смена PIN — через backend. Сам PIN никогда не логируется и не хранится в открытом виде.
- **Видимость в семье** — `familyVisible` синхронизируется. По умолчанию `true` для adult и `false` для kids; взрослый профиль может скрыть свои данные. Семейный экран показывает только профили с `true`.
- **Правила агрегации**:
  - Continue Watching: одна карточка на медиа; выбирается самый поздний `updatedAt`, показывается бейдж профиля и эпизод. Опционально — группировка по профилям (открытое решение).
  - История: объединённая лента с бейджем профиля; фильтр по профилю.
  - Watchlist: объединение; элемент показывает, какие профили добавили. Семейный экран read-only: удаление/добавление — через профиль-владелец.
  - Продолжение просмотра: если прогресс принадлежит другому профилю, предложить «Продолжить как Папа/Мама» с переключением активного профиля; для kids — PIN.
  - Записи с `profile_id=FAMILY_PROFILE_ID` запрещены (сервер → `rejected PROFILE_FAMILY_READONLY`); семейный экран ничего не пишет в БД.
- **Активный профиль** — `meta.activeProfileId`, per-device, не синхронизируется. Переключение меняет ключи `progress/history/watchlist/favorites/ratings/prefs`; семейный экран — вычисляемый режим, не активный профиль.
- **Удаление** — семейный экран удалить нельзя; удаление личного профиля требует подтверждения, создаёт tombstone профиля и всех его данных; retention 30 дней, затем purge. Восстановление в течение retention возможно, после — нет.
- **Создание оффлайн** — профиль создаётся локально с UUID и попадает в outbox; при конфликте имени сервер возвращает `rejected`, клиент предлагает переименовать.
- **Лимит и валидация** — сервер проверяет `kind`, длину/символы имени, `maturityRating`, размер `avatar` (URL/идентификатор, не blob), `familyVisible`, отсутствие записи данных под `FAMILY_PROFILE_ID`.
- **Legacy** — старые данные без профиля мигрируют в первый личный профиль (создаётся «Мой профиль», adult), а не в семейный экран.

## Дубликаты торрентов и проверки

Канонический идентификатор — `infohash` (BitTorrent v1 `btih`), нормализуется в lowercase hex; base32 конвертируется в hex. Для v2 (`btmh`) — отдельное поле в будущем, не смешивать с `btih`.

Проверки при добавлении (локально и на сервере):

1. **Формат и целостность**: `infohash` — 40 hex; `sizeBytes >= 0`; `fileIndex` входит в список файлов; `title` не пустой; запрещены `javascript:`/`file:` в URL постера.
2. **Точный дубликат по infohash**: новая запись не создаётся; возвращается существующая, добавляется/обновляется source-ссылка и media link. UI: «Уже в библиотеке», кнопка «Использовать».
3. **Дубликат по медиа**: `(mediaType, tmdbId, season, episode)` уже связан с другим infohash → предупреждение «Уже есть другой торрент для этого фильма/эпизода», добавление разрешено, пользователь выбирает `preferred`.
4. **Точный дубликат по magnet/.torrent**: сравнение `xt=urn:btih` и SHA-256 файла `.torrent` (только локально; magnet по умолчанию не синхронизируется) — считается тем же торрентом.
5. **Похожий релиз**: нормализованное название + год + размер ±2% → только предупреждение, без автослияния.
6. **Конфликт метаданных при sync**: тот же infohash, но разные `sizeBytes`/`title` → `conflict` с кодом `TORRENT_METADATA_MISMATCH`; серверное значение сохраняется, `metadataConflict=true`, UI просит подтвердить.
7. **Наличие на TorrServer**: перед добавлением проверить `POST /torrents {action:'get', hash}` (или list) на выбранном источнике; если торрент уже есть — не добавлять повторно, только обновить `torrentSources` (sourceId, fileIndex, availability).

Варианты политики дубликатов:

- **A. Слияние по infohash (выбрано).** Одна логическая запись, несколько source-ссылок и media links. Детерминированно, не плодит копии, переживает sync.
- **B. Разделять по `(sourceId, infohash)`.** Просто, но в UI появляются дубли одного и того же торрента на разных серверах; не рекомендуем.
- **C. Слияние по медиа-ключу.** Одна запись на фильм/эпизод; теряются качества, языки и разные версии — отклонено.
- **D. Нечёткое автослияние.** Максимально удобно, но ошибочные слияния необратимы — отклонено; fuzzy-проверка остаётся только предупреждением.

Правила удаления и sync:

- `deleted=true` удаляет торрент из библиотеки OMP на всех устройствах, но **не** удаляет его с TorrServer. Удаление с сервера — отдельное явное действие, не синхронизируется.
- Повторное добавление после tombstone разрешено только явным revive: op с `deleted=false`, `revive: true`, `intent: 'add'` и `baseSeq` (seq наблюдаемого tombstone) воскрешает запись, `addedAt` обновляется. Update-op к tombstone без `revive: true` -> `rejected TOMBSTONED`; revive с устаревшим `baseSeq` -> `rejected STALE_REVIVAL`; revive без `baseSeq` -> `rejected`.
- Если на другом устройстве нет source-ссылки, торрент отображается как «нет локальной копии»; поток с чужого устройства не поддерживается в v1.
- Магнит-ссылки и трекеры по умолчанию не синхронизируются (приватность/размер); синхронизируются `infohash`, отображаемое имя, размер, категория и media links.

## Sync Protocol (контракт)

- `POST /v1/sync/push`
  body: `{ deviceId, cursor, ops: [{ opId: uuid, entity, entityKey, fields, deleted?, intent?, revive?, consentToken?, profileDataEpoch?, clientTime, baseSeq? }] }`
  response: `{ results: [{ opId, status: "applied"|"conflict"|"rejected", seq?, server?, code? }], cursor }`
- `GET /v1/sync/pull?cursor=<seq>&limit=<n>`
  response: `{ changes: [{ entity, entityKey, fields, deleted, seq }], nextCursor, hasMore }`
   progress/history changes несут write-epoch строки (`dataEpoch` в `fields`,
   сохранён при коммите op'а из `profileDataEpoch`, правило 2); в bootstrap -
   то же для snapshot.
- `POST /v1/sync/bootstrap` — полный снапшот (эквивалент `cursor=0`); используется при потере курсора или новой установке.
- `GET /v1/sync/state` — `{ cursor, devices, serverTime }`.
- `WS /v1/events` — `userdata.changed { seq }`; клиент делает pull.
- `POST /v1/sync/consent` (авторизованная сессия устройства) - выдача consent token для profile data op'ов (правило 15 spec): body `{ profileId }` (выдаётся только после явного подтверждения пользователем видимости данных этого профиля на семейном экране; endpoint требует авторизованной сессии, профиль принадлежит аккаунту сессии); response `{ consentToken, expiresAt }` - токен привязан к аккаунту, `profileId` и устройству сессии (`deviceId`), короткий TTL, одноразовый; profile data op'ы целевого профиля требуют валидный токен, пока у профиля статус ожидания согласия видимости (иначе -> `rejected PROFILE_VISIBLE_REQUIRES_CONSENT`); любая смена видимости профиля аннулирует outstanding токены.

Правила:
1. `seq` — единственный порядок; клиентские часы не используются для разрешения конфликтов (только информационно).
2. Один op = одна сущность; `opId` идемпотентен (повтор возвращает тот же `applied_seq`); исключение: progress/history op обязан нести `profileDataEpoch` (отсутствие или невалидное значение -> `rejected PROFILE_DATA_EPOCH_REQUIRED`), а op с устаревшим `profileDataEpoch` (создан до удаления профиля) отклоняется `PROFILE_DATA_STALE_EPOCH` и не получает сохранённый `applied_seq`: op'и, записанные после начала первого pull (окно, пока устройство всё ещё считает профиль активным), очисткой не удаляются и остаются в outbox до явного выбора пользователя сохранить/отбросить; если после подтверждающего pull профиль всё ещё удалён (tombstone), удаляются только op'и, записанные до первого pull; если профиль восстановлен - op остаётся в удержании до явного выбора пользователя сохранить/отбросить (правило 16 spec User Data and Sync, CodeRabbit PR #8 rounds 24-27).
3. LWW: применяется последний по `seq`; `conflict` возвращается, если клиент прислал устаревшую правку с `baseSeq` (опционально) — клиент принимает серверное значение.
4. `history` — append-only, дедупликация по `eventId`; повторный push не создаёт дубль.
5. Tombstones: удаление - это запись с `deleted=true` и новым `seq`; pull доставляет её; физическая чистка по retention: профили и их каскадные данные - 30 дней, остальные сущности - 90 дней.
6. Если `cursor < min(retained_seq)`, сервер возвращает `full_resync_required`, клиент делает bootstrap.
7. Push принимает только `entityKey` в каноническом виде; неизвестная сущность → `rejected` с кодом.
8. `profile`: ключ `profileId`; семейный экран (`kind=family`) нельзя удалить/переименовать и нельзя писать под его `profileId`; имя уникально case-insensitive; лимит 8 личных профилей; `familyVisible` синхронизируется; удаление профиля tombstone-ит его данные.
9. `torrent`: ключ `infohash`; повторный push того же infohash не создаёт дубль, а сливает source-ссылки/media links; расхождение `sizeBytes` → `conflict TORRENT_METADATA_MISMATCH`.
10. `torrentMediaLink`: уникален по `(infohash, mediaType, tmdbId, season, episode)`; для одного медиа допускается несколько торрентов, `preferred` разрешается по `seq`.
11. `bootstrap` включает личные профили, библиотеку торрентов и media links; семейный экран вычисляется клиентом и не передаётся как данные. Если у аккаунта нет личного профиля (legacy), сервер создаёт «Мой профиль» (adult) и переносит туда данные.
12. Перед применением pull клиент проверяет канонический ключ и отбрасывает записи с невалидным `infohash`/`profileId` (логируется код, не данные); `FAMILY_PROFILE_ID` в данных → `rejected PROFILE_FAMILY_READONLY`.

## Pairing Protocol (QR)

- `POST /v1/pairing/start` (TV, без сессии, rate limit)
  body: `{ deviceName, platform, appVersion }`
  response: `{ pairingId, userCode, pollSecret, expiresAt, qrPayload }`; `pollSecret` — только для TV, в QR не входит
- `GET /v1/pairing/{pairingId}` (TV polling, требуется `pollSecret` в заголовке `X-Pairing-Secret`)
  response: `{ status: "pending"|"approved"|"expired"|"cancelled", deviceToken?, accountId?, profileId?, sourceUrl? }`; без `pollSecret` или с неверным → 404; для `expired`/`cancelled` — только статус, без токена; device token при `approved` идемпотентен (повторный polling с тем же секретом возвращает тот же токен)
- `POST /v1/pairing/approve` (phone/desktop, авторизован)
  body: `{ pairingId, profileId, sourceUrl? }`
  response: `{ status, deviceId }`
- `POST /v1/pairing/{pairingId}/cancel` (TV или телефон)
- `DELETE /v1/devices/{deviceId}` — отзыв устройства.
- `GET /v1/devices` — список устройств аккаунта (имя, платформа, lastSeenAt).

Правила:
1. `pairingId` — uuid, `userCode` — 6–8 цифр, TTL 2–5 минут, одноразовый.
2. В QR нет пароля/сессии/URL с credentials; `sourceUrl` — только после подтверждения.
3. `deviceToken` — отдельный, ограниченный, revocable; не равен refresh token пользователя.
4. `approve` требует валидную сессию; профиль должен принадлежать аккаунту; `sourceUrl` проходит SSRF-валидацию (http/https, локальные адреса разрешены только как LAN-кандидат).
5. Все попытки логируются без `userCode`/`pairingId` в связке с accountId; после N неудач — блокировка.
6. `pollSecret` — TV-only, генерирует backend при `start`, отдаётся только TV; polling без него → 404. Секрет валиден весь срок жизни пейринга, включая терминальные состояния: polling с валидным секретом возвращает статус `expired`/`cancelled` без токена. После `approved` токен выдаётся идемпотентно (тот же токен при повторном polling); секрет инвалидируется через grace-период после `approved` (например, 60 с), затем polling → 404. В QR и в ответах для телефона не фигурирует.

## План 0 — Решения и документация

### Task 0.1: Research TorrServer

**Files:** Create `docs/knowledge/15-Research/TorrServer Integration.md`

- [ ] Зафиксировать лицензию, платформы, API, ограничения (iOS 18, Android exec, Tizen/webOS), unauthenticated `/stream`.
- [ ] Зафиксировать mDNS `_torrserver._tcp`, TXT-поля, `EnableBonjour`, embedded-kit (`StartServer`, только loopback) и отсутствие Android AAR.
- [ ] Исследовать LAN-discovery на TV: Tizen native DNSSD/SSDP, webOS Luna/SSDP, Android TV `NsdManager`; что доступно web-приложению, а что только нативному мосту.
- [ ] Исследовать QR-пейринг: device-code flow, ограничения камеры на TV, прямые LAN-варианты, безопасность.
- [ ] Раздел «Лицензионный анализ»: GPL-3.0, static link iOS, App Store 5.2.3; сравнить режимы «сеть», «managed install», «встроенная библиотека» и обязанности при каждом; отдельно — обязанности OMP Cloud, если он распространяет модифицированный TorrServer.
- [ ] Sources с датой 2026-12-08: `server/docs/swagger.json`, `server/bonjour/bonjour.go`, `server/mobile/torrserverkit/torrserverkit.go`.

### Task 0.2: ADR-015 TorrServer Integration Mode

**Files:** Create `docs/knowledge/11-ADR/ADR-015 TorrServer Integration Mode.md`; Modify `Decision Log`.

- [ ] Decision: поддерживаются оба режима — сетевой и на устройстве (desktop/mobile); на TV TorrServer не устанавливается. Для on-device зафиксировать форму: рекомендация — B (managed sidecar) на Windows/macOS, A (пользовательский экземпляр) на мобильных до появления одобренной формы C; бандлинг/встраивание — только после юридического заключения по GPL.
- [ ] Consequences: на iOS/Android возможны ограничения (iOS 18/GPL, Android AAR/exec); TV работает только с LAN/Cloud; фоновый сервер на mobile — по решению ОС.
- [ ] Security: Basic-креды в secure storage; self-signed TLS только по явному подтверждению с fingerprint; `/stream` без auth — предупреждение пользователю; локальный экземпляр слушает только loopback.

### Task 0.3: ADR-016 Device User Data Store

- [ ] Decision: IndexedDB v1; SQLite — только кэш, позже, за тем же интерфейсом.
- [ ] Consequences: квоты/вытеснение; экспорт/импорт как backup; нет шифрования at-rest (компенсация — минимизация данных).

### Task 0.4: ADR-017 User Data Sync Protocol

- [ ] Decision: server-authoritative LWW + outbox + cursor + tombstones; без CRDT. Протокол покрывает профили, прогресс, историю, watchlist и библиотеку торрентов.
- [ ] Consequences: простота и TV-совместимость ценой редких потерь «одновременных» правок; полный resync при разрыве курсора; слияние торрентов по infohash и отдельные правила для профилей.
- [ ] Privacy: история просмотров и библиотека торрентов — персональные данные; retention, удаление аккаунта, запрет логов с историей/infohash.

### Task 0.5: ADR-018 TorrServer Discovery and Local Engine

**Files:** Create `docs/knowledge/11-ADR/ADR-018 TorrServer Discovery and Local Engine.md`; Modify `Decision Log`.

- [ ] Decision: mDNS `_torrserver._tcp` + loopback probe + ручной URL; TV — ручной URL/QR/список URL без секретов; опциональный subnet probe только desktop/mobile.
- [ ] Decision: жизненный цикл локального экземпляра (порт, dataDir, запуск/остановка, health, обновления, checksum, GPL notice), если выбран режим A/B/C.
- [ ] Security: недоверенные найденные экземпляры, никаких автоматических кредов, TLS fingerprint.

### Task 0.6: ADR-019 Torrent Library Sync and Deduplication

**Files:** Create `docs/knowledge/11-ADR/ADR-019 Torrent Library Sync and Deduplication.md`; Modify `Decision Log`.

- [ ] Decision: библиотека торрентов синхронизируется; канонический ключ — `infohash`; одинаковый infohash сливается в одну запись; разные торренты для одного медиа разрешены с предупреждением; fuzzy-проверка не сливает автоматически.
- [ ] Decision: source-ссылки (`sourceId`, доступность, fileIndex на конкретном TorrServer) остаются device-local; magnet/трекеры по умолчанию не синхронизируются.
- [ ] Consequences: удаление из библиотеки не удаляет с TorrServer; «нет локальной копии» на другом устройстве; конфликты метаданных требуют подтверждения.
- [ ] Privacy/legal: infohash может указывать на контент; минимизация полей, запрет логов, удаление аккаунта.

### Task 0.7: ADR-020 User Profiles and Family Screen

**Files:** Create `docs/knowledge/11-ADR/ADR-020 User Profiles and Family Screen.md`; Modify `Decision Log`.

- [ ] Decision: личные профили + виртуальный семейный экран-агрегат (`kind=family`), до 8 личных; уникальные имена; активный профиль per-device.
- [ ] Decision: `familyVisible` на личных профилях (adult — true по умолчанию, kids — false), семейный экран только для adult, read-only, без собственных данных.
- [ ] Consequences: миграция legacy-данных в первый личный профиль; удаление профиля tombstone-ит данные; лимит профилей; правила агрегации Continue Watching/history/watchlist.
- [ ] Privacy: профили детей — чувствительные данные; `familyVisible` по умолчанию скрывает kids; запрет логов, удаление.

### Task 0.8: Спецификации и индексы

**Files:** Create `docs/knowledge/07-Integrations/TorrServer Integration.md`, `docs/knowledge/06-Backend/User Data and Sync.md`; Modify `docs/knowledge/04-Modules/Module Catalog.md`, `docs/knowledge/07-Integrations/Integration Overview.md`, `docs/knowledge/05-Platforms/Platform Strategy.md`, `docs/knowledge/10-UX/UI Principles.md` (профили), `docs/knowledge/14-Roadmap/Roadmap.md`.

- [ ] TorrServer Integration: режимы (сеть/on-device), discovery (включая TV), лицензия, API, ограничения платформ.
- [ ] User Data and Sync: сущности, профили и семейный экран, дубликаты торрентов, контракт `/v1/sync/*`, pairing `/v1/pairing/*`, retention, privacy.
- [ ] Добавить модули `torrserver`, `userdata`, `profiles`, `pairing` и интеграции TorrServer в каталоги; обновить roadmap.

### Task 0.9: ADR-021 QR Pairing and TV Discovery

**Files:** Create `docs/knowledge/11-ADR/ADR-021 QR Pairing and TV Discovery.md`; Modify `Decision Log`.

- [ ] Decision: TV/Android TV не устанавливают TorrServer; discovery — Android TV `NsdManager`, Tizen/webOS — native mDNS/SSDP bridge, иначе QR/cloud/manual URL.
- [ ] Decision: QR-пейринг через backend device-code flow; телефон/десктоп подтверждает, TV получает device token; опционально передаётся URL TorrServer без пароля.
- [ ] Alternatives: прямой LAN-пейринг, QR только с URL, ручной код; почему не выбраны.
- [ ] Security: TTL, one-time, rate limit, no secrets in QR, revocable device token, SSRF-валидация `sourceUrl`.

---

## План 1 — TorrServer adapter (клиент)

**Files:**
- Create: `modules/torrserver/package.json`, `tsconfig.json`, `src/index.ts`, `src/types.ts`, `src/client.ts`, `src/url.ts`, `src/auth.ts`, `src/errors.ts`, `src/client.test.ts`, `src/url.test.ts`
- Create: `modules/torrserver/src/transport.ts` (интерфейс, как в Seerr-плане)
- Create: `modules/torrserver/src/discovery/` (`candidates.ts`, `probe.ts`, `store.ts`, тесты)
- Create: `modules/torrserver/src/engine/` (`lifecycle.ts`, `port.ts`, `install.ts`, тесты; платформенные адаптеры — в `apps/*`)

**Interfaces:**
```ts
export interface TorrServerClient {
  ping(): Promise<TorrServerStatus>;                       // GET /echo
  getSettings(): Promise<TorrServerSettings>;              // POST /settings {action:'get'}
  listTorrents(): Promise<TorrentInfo[]>;                  // POST /torrents {action:'list'}
  getTorrent(hash: string): Promise<TorrentInfo>;          // POST /torrents {action:'get', hash}
  hasTorrent(hash: string): Promise<boolean>;              // get; not found -> false
  addTorrent(input: { link?: string; file?: Blob; title?: string; poster?: string; category?: string }): Promise<TorrentInfo>;
  removeTorrent(hash: string): Promise<void>;              // {action:'rem'}
  dropTorrent(hash: string): Promise<void>;                // {action:'drop'}
  getStat(hash: string): Promise<TorrentStat>;             // GET /stat
  buildStreamUrl(hash: string, fileIndex: number): string; // /stream?link&index&play
  getViewed(): Promise<ViewedEntry[]>;                     // POST /viewed {action:'list'}
  setViewed(e: { hash: string; fileIndex: number; timecode: number }): Promise<void>;
  getSubtitles(hash: string, fileIndex: number): Promise<SubtitleTrack[]>; // GET /subs/{hash}/{id}
}
```

### Task 1.1: URL и безопасность

- [ ] Тесты `url.ts`: нормализация `http://host:8090/` → без хвостового слэша; запрет `file:`, `javascript:`, пустого host; поддержка IPv4/IPv6/hostname; порт по умолчанию 8090; путь `/stream` строится через `URL`/`URLSearchParams` с `encodeURIComponent`.
- [ ] Тесты `auth.ts`: Basic-заголовок строится из пары, не логируется; 401 → `TorrServerAuthError`; повтор без кредов не выполняется.
- [ ] TLS-only credentials: Basic-креды и токены передаются только по HTTPS (минимум TLS 1.2); соединения, согласовавшие TLS 1.1/1.0, отклоняются (`InsecureTransportError`); единственное исключение — HTTP на loopback (`127.0.0.1`/`::1`). LAN-экземпляр — только по HTTPS, в том числе self-signed сертификат после явного подтверждения fingerprint пользователем (fingerprint гарантирует TLS, а не plaintext HTTP). Попытка отправить креды по HTTP на не-loopback хост (включая LAN-экземпляр без TLS) → `InsecureTransportError`, запрос не выполняется; UI предлагает включить TLS на экземпляре или подключиться без кредов.
- [ ] Политика редиректов: на любом редиректе заголовок `Authorization` снимается; HTTPS→HTTP downgrade запрещён (исключение — loopback); цепочка редиректов ограничена (≤3) и каждый переход проходит ту же SSRF-валидацию, что и исходный URL.
- [ ] Тесты: креды по `http://` на не-loopback хост не отправляются; TLS < 1.2 (согласованная версия) → соединение отклоняется, креды не отправляются; HTTPS на LAN-хост с неподтверждённым self-signed сертификатом → креды не отправляются до подтверждения fingerprint; `Authorization` снимается на редиректе; https→http редирект блокируется; цепочка >3 редиректов → ошибка.
- [ ] Реализовать; Run: `pnpm --filter @omp/torrserver test` → PASS.

### Task 1.2: Клиент API

- [ ] Тесты на fake transport: точные пути/методы/тела (`/torrents` add/list/get/rem/drop; `/viewed` set/list), таймаут, 5xx → retry ≤2, 401 → auth error, 404 → not found, невалидный JSON → error.
- [ ] `hasTorrent` возвращает `false` на 404 и не бросает; используется для проверки наличия перед добавлением.
- [ ] Маппинг ответов в собственные типы (`TorrentInfo`, `TorrentStat`, `ViewedEntry`) без протекания upstream-полей в UI.
- [ ] `getStat` и `buildStreamUrl` не делают запросов; stream URL — чистая функция (тестируется отдельно).
- [ ] Run: `pnpm --filter @omp/torrserver test` → PASS.

### Task 1.3: Контрактные тесты против реального TorrServer

- [ ] CI job (nightly, не на каждый PR): `docker run --rm -d -p 8090:8090 ghcr.io/yourok/torrserver:latest`; тесты `ping`, `getSettings`, `listTorrents`, `getViewed` (set/list), `buildStreamUrl` (HTTP 200/206 не обязателен без пиров — проверять только формирование URL).
- [ ] Отдельный тест: `/stream` и `/play` доступны без Basic — зафиксировать в документации как риск, не «чинить» на клиенте.

### Task 1.4: Хранилище источников

- [ ] `TorrServerSourceStore` с интерфейсом `SecretStore` (Keychain/Keystore/OS secret store); тест: пароль не попадает в IndexedDB и в логи; удаление источника удаляет секрет.
- [ ] Поля `kind`/`discovery`/`version`/`lastSeenAt`; тест: дедупликация по `(host, port)`, обновление `lastSeenAt`, ручной источник не перезаписывается mDNS-кандидатом с тем же адресом.
- [ ] Платформенные реализации — отдельные задачи в `apps/*`.

### Task 1.5: Discovery (mDNS + loopback + ручной URL)

**Interfaces:**
```ts
export interface DiscoveryProvider {           // платформенная реализация
  start(onFound: (c: DiscoveredInstance) => void): Promise<void>;
  stop(): Promise<void>;
}
export interface DiscoveredInstance {
  instanceName: string; host: string; port: number; https: boolean;
  txt: { version?: string; path?: string; httpsPort?: string };
  source: "mdns" | "loopback" | "probe" | "manual";
}
export class DiscoveryService {
  constructor(providers: DiscoveryProvider[], prober: CandidateProber, store: TorrServerSourceStore);
  refresh(): Promise<TorrServerSource[]>;   // loopback -> mDNS -> probe -> manual, dedup
  list(): TorrServerSource[];
}
```

- [ ] Тест `candidates.ts`: дедупликация `(host, port)` и instance name; приоритет loopback → LAN → cloud → manual; устаревшие записи (TTL) удаляются, ручные — нет; IPv6-адрес формируется в скобках.
- [ ] Тест `probe.ts`: `GET /echo` → `ok`; 401 → `auth_required`; self-signed TLS → `self_signed` (без отправки кредов); timeout/refused → `unreachable`; параллельные probe ограничены (например, 8) и не дольше N секунд.
- [ ] Тест loopback-probe: `127.0.0.1:8090` проверяется первым и не дублируется mDNS; если порт занят другим приложением (не TorrServer) — кандидат отбрасывается.
- [ ] Правило: найденные экземпляры не подключаются автоматически; креды не отправляются до явного выбора пользователя.
- [ ] Провайдеры по платформам: desktop/mobile — mDNS; Android TV — `NsdManager` через нативную обёртку (WebView получает события через мост); Tizen/webOS — native DNSSD/SSDP-мост, при отсутствии — `null` провайдер и UI предлагает QR/cloud/manual URL.
- [ ] Тест: при `null`/недоступном провайдере `DiscoveryService.refresh()` не падает, возвращает loopback/manual и флаг `mdnsUnavailable=true`, UI показывает «поиск в сети недоступен» и QR-вариант.
- [ ] Run: `pnpm --filter @omp/torrserver test` → PASS.

### Task 1.6: Локальный экземпляр (desktop/mobile)

**Interfaces:**
```ts
export interface LocalEngine {
  status(): Promise<LocalEngineStatus>;                 // stopped|starting|running|failed
  start(opts: { dataDir: string; port?: number }): Promise<LocalEngineStatus>;
  stop(): Promise<void>;                                // graceful, затем kill по таймауту
  pickPort(preferred?: number): Promise<number>;        // 8090 -> 8091..8100, bind-check
  ensureHealthy(): Promise<{ version: string; baseUrl: string }>;
}
```

- [ ] Тест `port.ts`: 8090 занят → 8091; диапазон исчерпан → понятная ошибка; слушать только loopback; повторный `start` идемпотентен.
- [ ] Тест `lifecycle.ts` (fake process): старт → health `/echo`; crash → backoff-restart (ограниченное число); `stop` дожидается завершения; второй экземпляр на loopback не запускается — используется существующий.
- [ ] Тест `install.ts`: checksum mismatch → отказ и удаление загрузки; версия не из allowlist → отказ; источник только официальный GitHub/ghcr; GPL-notice доступен в UI.
- [ ] Платформенные адаптеры (Tauri sidecar, Android/iOS — по выбранной форме) реализуются в `apps/*` и покрываются smoke-тестами Плана 6.
- [ ] Run: `pnpm --filter @omp/torrserver test` → PASS.

---

## План 2 — Локальная БД (IndexedDB)

**Files:** Create `modules/userdata/package.json`, `src/store.ts`, `src/schema.ts`, `src/migrations.ts`, `src/outbox.ts`, `src/profiles.ts`, `src/torrents.ts`, `src/dedupe.ts`, `src/store.test.ts`, `src/migrations.test.ts`, `src/profiles.test.ts`, `src/torrents.test.ts`

**Interfaces:**
```ts
export interface UserDataStore {
  init(accountId: string): Promise<void>;
  getProgress(key: ProgressKey): Promise<Progress | undefined>;
  putProgress(value: Progress): Promise<void>;          // атомарно пишет данные + outbox
  listContinueWatching(limit: number): Promise<ContinueItem[]>;
  addHistory(event: HistoryEvent): Promise<void>;
  listHistory(page: Cursor, limit: number): Promise<HistoryPage>;
  isInWatchlist(key: MediaKey): Promise<boolean>;
  setWatchlist(key: MediaKey, added: boolean): Promise<void>;
  // favorites/ratings/lists/prefs — аналогично
  enqueue(op: OutboxOp): Promise<void>;
  pendingOps(limit: number): Promise<OutboxOp[]>;
  ackOps(opIds: string[]): Promise<void>;
  getCursor(): Promise<number>;
  setCursor(seq: number): Promise<void>;
  // profiles
  listProfiles(): Promise<Profile[]>;
  createProfile(input: ProfileInput): Promise<Profile>;
  updateProfile(profile: Profile): Promise<void>;
  deleteProfile(profileId: string): Promise<void>;
  getActiveProfileId(): Promise<string>;
  setActiveProfileId(profileId: string): Promise<void>;
  setProfileFamilyVisible(profileId: string, visible: boolean): Promise<void>;
  // family aggregate (derived, read-only)
  familyContinueWatching(limit: number): Promise<FamilyContinueItem[]>;
  familyHistory(page: Cursor, limit: number, profileIds?: string[]): Promise<FamilyHistoryPage>;
  familyWatchlist(page: Cursor, limit: number): Promise<FamilyWatchlistPage>;
  // torrent library
  findTorrent(infohash: string): Promise<Torrent | undefined>;
  upsertTorrent(input: TorrentInput): Promise<UpsertTorrentResult>;
  listTorrents(page: Cursor, limit: number): Promise<TorrentPage>;
  linkTorrent(link: TorrentMediaLink): Promise<void>;
  findMediaLinks(key: MediaKey): Promise<TorrentMediaLink[]>;
  removeTorrent(infohash: string): Promise<void>;
  // device-local availability (не синхронизируется)
  listTorrentSources(infohash: string): Promise<TorrentSourceRef[]>;
  putTorrentSource(ref: TorrentSourceRef): Promise<void>;
  removeTorrentSources(sourceId: string): Promise<void>;
  exportAll(): Promise<ExportBundle>;
  importAll(bundle: ExportBundle): Promise<void>;
}
```

### Task 2.1: Схема и миграции

- [ ] Тест (`fake-indexeddb`): открытие создаёт все stores и индексы; повторное открытие не теряет данные; `upgrade v1→v2` добавляет store без потери; неизвестная версия → ошибка с понятным кодом.
- [ ] Реализовать `schema.ts`/`migrations.ts`; Run: `pnpm --filter @omp/userdata test` → PASS.

### Task 2.2: Атомарные записи и outbox

- [ ] Тест: `putProgress` в одной транзакции пишет `progress` и `outbox`; при ошибке транзакции нет ни данных, ни op; `ackOps` удаляет только переданные; повторный `putProgress` с тем же opId не дублирует.
- [ ] Реализовать; Run → PASS.

### Task 2.3: Запросы «Продолжить просмотр» и история

- [ ] Тест: фильм с `positionMs > 2%` и `completed=false` попадает в continue; завершённый — нет; сериал отдаёт последний эпизод; сортировка по `updatedAt` desc; лимит и пагинация истории; удаление старше лимита (например, 5000 событий) с сохранением агрегатов.
- [ ] Реализовать; Run → PASS.

### Task 2.4: Экспорт/импорт и квоты

- [ ] Тест: `exportAll` → `importAll` в чистую БД даёт эквивалент (включая профили, торренты, media links); импорт не трогает `torrserverSources`, `torrentSources` и `activeProfileId`; импорт дублей по infohash сливает в одну запись, а не создаёт копии; при `QuotaExceededError` — понятная ошибка и предложение очистить кэш картинок.
- [ ] Реализовать; Run → PASS.

### Task 2.5: Профили и семейный экран

- [ ] `schema.ts`: store `profiles`; `FAMILY_PROFILE_ID` — виртуальный `kind=family`, не хранит данные; при первом открытии создаётся первый личный профиль «Мой профиль» (adult) и `meta.activeProfileId` указывает на него; повторное открытие не дублирует.
- [ ] Тест: создание adult/kids; имя trim, 1–40 символов; case-insensitive дубликат отклоняется; лимит 8 личных профилей; семейный экран нельзя удалить/переименовать; удаление личного профиля tombstone-ит его данные.
- [ ] Тест: `familyVisible` по умолчанию true для adult, false для kids; переключение видимости не создаёт записей в outbox для family; `FAMILY_PROFILE_ID` нельзя использовать для progress/history/watchlist.
- [ ] Тест: смена активного профиля меняет выборки `progress/history/watchlist`, но библиотека торрентов остаётся общей; активный профиль не попадает в outbox.
- [ ] Тест миграции: legacy-записи с `profile_id=null` переносятся в первый личный профиль («Мой профиль») без потери; семейный экран остаётся пустым (вычисляемым).
- [ ] Реализовать `src/profiles.ts`; Run: `pnpm --filter @omp/userdata test` → PASS.

### Task 2.6: Библиотека торрентов и проверки дубликатов

- [ ] `src/dedupe.ts`: нормализация infohash (hex/base32), проверка 40 hex, `fileIndex` в диапазоне, `sizeBytes >= 0`; тест на невалидные значения.
- [ ] Тест exact duplicate: повторный `upsertTorrent` с тем же infohash не создаёт вторую запись, обновляет `lastUsedAt` и source-ссылку; возвращает `{ status: "existing", torrent }`.
- [ ] Тест media duplicate: два разных infohash для одного `(mediaType, tmdbId, season, episode)` → `{ status: "media_conflict", existingLinks }`, запись создаётся, `preferred` выставляется явно.
- [ ] Тест fuzzy duplicate: похожее название/год/размер → только `{ status: "similar", candidates }`, без слияния.
- [ ] Тест конфликта метаданных: тот же infohash, другой `sizeBytes` → `metadataConflict=true`, исходные поля не перезаписываются молча.
- [ ] Тест удаления/воскрешения: `removeTorrent` → tombstone; повторное добавление снимает tombstone и обновляет `addedAt`.
- [ ] Реализовать `src/torrents.ts`; Run → PASS.

### Task 2.7: Связи торрент↔медиа

- [ ] Тест: `linkTorrent` уникален по `(infohash, mediaType, tmdbId, season, episode)`; повторный вызов обновляет `fileIndex`/`preferred`; `findMediaLinks` возвращает все варианты с сортировкой preferred → addedAt.
- [ ] Тест: удаление торрента tombstone-ит его media links; удаление media link не удаляет торрент.
- [ ] Тест: локальные `torrentSources` (sourceId, infohash, fileIndex, availability) не попадают в outbox/export; удаление источника удаляет связанные записи.
- [ ] Реализовать; Run → PASS.

### Task 2.8: Семейный экран (агрегация)

- [ ] `familyContinueWatching`: объединяет `progress` профилей с `familyVisible=true`; одна карточка на `(mediaType, tmdbId)` с самым поздним `updatedAt`; для сериала — последний эпизод; бейдж профиля; сортировка по `updatedAt` desc.
- [ ] Тест: два профиля смотрят один фильм — одна карточка, выбран более поздний прогресс; разные сериалы — разные карточки; завершённые (`completed=true` или ≥95%) не попадают; фильтр по профилю.
- [ ] `familyHistory`: объединённая лента с `profileId`, `deviceId`, временем; пагинация; фильтр по профилям; kids-профиль с `familyVisible=false` отсутствует.
- [ ] `familyWatchlist`: объединение watchlist; элемент содержит список профилей; сортировка по `addedAt` desc; read-only.
- [ ] Тест: `familyVisible=false` скрывает профиль; включение/выключение видимости сразу меняет семейный экран; данные не дублируются при повторном sync; семейный экран не пишет в outbox.
- [ ] Тест: попытка записи `progress/history/watchlist` с `FAMILY_PROFILE_ID` отклоняется локально.
- [ ] Реализовать; Run → PASS.

---

## План 3 — Sync engine (клиент)

**Files:** Create `modules/userdata/src/sync/engine.ts`, `pushQueue.ts`, `pull.ts`, `conflicts.ts`, `engine.test.ts`

**Interfaces:**
```ts
export interface SyncApi {
  push(req: PushRequest): Promise<PushResponse>;
  pull(cursor: number, limit: number): Promise<PullResponse>;
  bootstrap(): Promise<BootstrapResponse>;
}
export class SyncEngine {
  constructor(store: UserDataStore, api: SyncApi, opts: { batchSize: number; backoffMs: number });
  syncOnce(): Promise<SyncResult>;      // push pending -> pull -> apply -> advance cursor
  start(): void;                        // периодический + по событию
  stop(): void;
}
```

### Task 3.1: Push с идемпотентностью

- [ ] Тест: 3 ops → один push; `applied` → ack и удаление из outbox; `conflict` → применяется `server`-состояние, op удаляется; исключение - op, сохранённый пользователем при восстановлении профиля: остаётся в outbox для явного разрешения конфликта (клиент показывает серверное и оффлайн-значения, перезапись только после явного действия пользователя, правило 16 spec); `rejected` → обработка по коду: `PROFILE_VISIBLE_REQUIRES_CONSENT` → op остаётся в удержании outbox до согласия (токен через `POST /v1/sync/consent`); `PROFILE_DATA_STALE_EPOCH` → op остаётся в удержании и разрешается по правилу 2 (op, записанный после первого pull, либо восстановленный профиль → явный выбор пользователя сохранить/отбросить; op, записанный до первого pull, при подтверждённом tombstone → удаляется; различие до/после recovery-pull - по персистентной границе восстановления (syncState.recoveryBoundaries + queueOrder op'а, монотонный счётчик, не часы), переживает перезапуск приложения); прочие rejected → op удаляется с логом причины; сеть упала → ops остаются, `attempts++`, backoff растёт экспоненциально.
- [ ] Run → PASS.

### Task 3.2: Pull и применение

- [ ] Тест: изменения применяются в одной транзакции с обновлением курсора; дубликат `seq` идемпотентен; `hasMore` → следующий pull; `full_resync_required` → bootstrap и замена локальных синхронизируемых данных (кроме outbox).
- [ ] Run → PASS.

### Task 3.3: Конфликты и две симуляции устройств

- [ ] Тест «два устройства»: A ставит watchlist, B удаляет — побеждает более поздний `seq`; A смотрит до 10:00, B до 20:00 — после sync оба видят 20:00; A оффлайн 3 операции → после reconnect все применены; повторный push не создаёт дублей.
- [ ] Тест часового сдвига: `clientTime` в прошлом/будущем не влияет на порядок.
- [ ] Run → PASS.

### Task 3.4: Триггеры синхронизации

- [ ] События: старт приложения, вход в аккаунт, пауза/конец playback, изменение watchlist, WS `userdata.changed`, выход из оффлайна (`online` event). Тест: не более одного параллельного `syncOnce`, повторный вызов — no-op.
- [ ] Run → PASS.

### Task 3.5: Синхронизация профилей и торрентов

- [ ] Профили: A создаёт профиль → B получает его в pull; переименование на A и B → LWW по `seq`; удаление на A tombstone-ит профиль и его данные на B; семейный экран не удаляется/не переименовывается и не принимает данные.
- [ ] `familyVisible`: A выключает видимость профиля → B после pull скрывает его из семейного экрана; включение возвращает; флаг синхронизируется, сами агрегаты — нет.
- [ ] Семейный экран: A и B после sync показывают одинаковую агрегацию (Continue Watching/history/watchlist) из локальных данных; дублей нет; записи с `FAMILY_PROFILE_ID` отклоняются.
- [ ] Торренты: A и B оффлайн добавляют один и тот же infohash → после reconnect одна запись, media links объединены, дублей нет; повторный push идемпотентен.
- [ ] Торренты: A и B добавляют разные infohash для одного эпизода → оба сохранены, `preferred` разрешается по `seq`, UI получает предупреждение.
- [ ] Торренты: конфликт `sizeBytes` для одного infohash → `conflict TORRENT_METADATA_MISMATCH`, `metadataConflict=true`, запись не размножается.
- [ ] Source-ссылки: после pull на B запись есть, но `torrentSources` пуст → статус «нет локальной копии»; source-ссылки A не попали в outbox/pull.
- [ ] Удаление/воскрешение: A удаляет торрент, B добавляет его снова после pull → tombstone снят по более позднему `seq`, запись одна.
- [ ] Run → PASS.

---

## План 4 — Backend `userdata` (Go)

**Files:** Create `backend/internal/userdata/model.go`, `service.go`, `handler.go`, `seq.go`, `profiles.go`, `torrents.go`, `dedupe.go`, `pairing.go`, `migrations/0002_userdata.sql`, тесты

**Interfaces:**
```go
type Service struct{ /* repo, seq */ }
func (s *Service) Push(ctx context.Context, accountID uuid.UUID, req PushRequest) (PushResponse, error)
func (s *Service) Pull(ctx context.Context, accountID uuid.UUID, cursor int64, limit int) (PullResponse, error)
func (s *Service) Bootstrap(ctx context.Context, accountID uuid.UUID) (BootstrapResponse, error)
```

### Task 4.1: Схема и последовательность

- [ ] Миграция: таблицы из Data Model, включая `profiles` (`family_visible`), `torrents`, `torrent_media_links`, `devices`, `device_tokens`, `device_pairings` (`poll_secret_hash`, `poll_secret_expires_at`, `device_token_id`); индексы `(account_id, seq)`, unique-индекс имён профилей, `sync_seq`, `sync_ops`.
- [ ] Тест: два параллельных push получают разные `seq` без разрывов; `seq` монотонен на аккаунт; другой аккаунт начинает с 1.
- [ ] Тест: при создании аккаунта создаётся первый личный профиль «Мой профиль» (adult); `FAMILY_PROFILE_ID` — виртуальный, данные под ним не создаются; повторное создание идемпотентно.

### Task 4.2: Push/Pull

- [ ] Тест: идемпотентность `opId`; LWW по `seq`; `history` append-only; tombstone доставляется в pull; неизвестная сущность → `rejected`; лимит батча (например, 200) и тела (256 KiB); `cursor` больше `last_seq` → пустой ответ.
- [ ] Run: `cd backend && go test ./internal/userdata` → PASS.

### Task 4.3: Auth, rate limit, WS

- [ ] `account_id` только из сессии (ADR-005); rate limit на push (например, 60/мин); WS-уведомление `userdata.changed {seq}` после коммита; аудит удаления данных.
- [ ] Тест: запрос без сессии → 401; чужой `account_id` в теле игнорируется; WS-событие приходит после успешного push.

### Task 4.4: Privacy

- [ ] `DELETE /v1/userdata` — удаление всех данных аккаунта (кроме агрегатов биллинга), идемпотентно; тест: после удаления pull/bootstrap пусты, `sync_ops` очищены.
- [ ] Логи не содержат `tmdbId`/историю/`infohash` (тест на редактирование).

### Task 4.5: Профили (backend)

- [ ] Валидация: `profileId` uuid, имя 1–40 после trim, `kind=adult|kids` для личных, `maturityRating` из allowlist, лимит 8 личных профилей; `familyVisible` bool; `pinHash` — только Argon2id-формат, не открытый PIN.
- [ ] Тест: создание adult/kids; case-insensitive дубликат имени → `rejected PROFILE_NAME_TAKEN`; 9-й профиль → `rejected PROFILE_LIMIT`; `FAMILY_PROFILE_ID` нельзя создать/удалить/переименовать и нельзя писать под ним (`PROFILE_FAMILY_READONLY`).
- [ ] Тест: `familyVisible` сохраняется и синхронизируется; kids по умолчанию `false`; запись `progress/history/watchlist` с `FAMILY_PROFILE_ID` отклоняется.
- [ ] Тест: удаление профиля tombstone-ит профиль и все его записи в одной транзакции; stale push с меньшим `seq` не воскрешает.
- [ ] `bootstrap` возвращает личные профили; семейный экран клиент вычисляет сам; при отсутствии личного профиля создаётся «Мой профиль».
- [ ] Run: `go test ./internal/userdata` → PASS.

### Task 4.6: Торренты и дубликаты (backend)

- [ ] Валидация: `infohash` 40 hex после нормализации (hex/base32), `sizeBytes >= 0`, `fileIndex >= 0`, `title` 1–300, `category` из allowlist; magnet/tracker поля отклоняются или игнорируются.
- [ ] Тест: concurrent push одного infohash с двух устройств → одна запись, оба `opId` получают `applied`/`merged` с корректным `seq`, дублей нет.
- [ ] Тест: тот же infohash с другим `sizeBytes` → `conflict TORRENT_METADATA_MISMATCH`, `metadata_conflict=true`, исходные поля не перезаписываются.
- [ ] Тест: два разных infohash для одного медиа → обе записи и media links, `preferred` по `seq`; exact duplicate media link идемпотентен.
- [ ] Тест: удаление — tombstone `torrents` и связанных links; повторное добавление снимает tombstone; удаление не вызывает запросов к TorrServer.
- [ ] Run → PASS.

### Task 4.7: Миграция legacy-данных

- [ ] Миграция: `profile_id IS NULL` → первый личный профиль (при отсутствии создать «Мой профиль», adult) для progress/history/watchlist/favorites/ratings/lists/prefs; `FAMILY_PROFILE_ID` не используется как владелец данных.
- [ ] Тест: до/после миграции количество записей совпадает; семейный экран вычисляется пустым/агрегированным, но не содержит собственных строк; повторный запуск миграции идемпотентен; rollback не оставляет `not null` нарушений.
- [ ] Run → PASS.

### Task 4.8: QR pairing (backend)

- [ ] `POST /v1/pairing/start`: без сессии, rate limit по IP; создаёт `pairingId`, `userCode`, `pollSecret` (CSPRNG, энтропия ≥256 бит), TTL 2–5 мин; возвращает `qrPayload` и TV-only `pollSecret` (в QR не входит).
- [ ] `GET /v1/pairing/{pairingId}`: TV polling с проверкой `pollSecret` (заголовок `X-Pairing-Secret`); без секрета или с неверным → 404 без раскрытия существования пейринга; `pending|approved|expired|cancelled`; при `approved` — device token, accountId, profileId, sourceUrl.
- [ ] `POST /v1/pairing/approve`: только авторизованный; проверяет TTL/статус/принадлежность профиля; опционально `sourceUrl` с SSRF-валидацией; привязывает `deviceId`; `pollSecret` остаётся валиден для доставки токена и инвалидируется через grace-период (например, 60 с) после `approved`.
- [ ] `POST /v1/pairing/{pairingId}/cancel`, `GET /v1/devices`, `DELETE /v1/devices/{deviceId}`; отзыв инвалидирует device token.
- [ ] Тест: QR без секретов; polling без `pollSecret` и с неверным `pollSecret` → 404; polling с валидным секретом в состоянии `expired` → статус `expired` без токена; device token идемпотентен — два polling с валидным секретом после `approved` возвращают один и тот же токен; после grace-периода polling с секретом → 404; повторный approve → `pairing_not_pending`; истёкший код → `pairing_expired`; чужой `profileId` → `rejected`; `sourceUrl` с `file:`/`javascript:` → `rejected`; device token не равен пользовательскому refresh token.
- [ ] Тест: после approve TV получает токен и bootstrap; после revoke (`device_tokens.status='revoked'`, `revoked_at`) — 401; состояние пейринга переживает рестарт backend (polling с тем же секретом после рестарта работает до истечения grace-периода).
- [ ] Run: `go test ./internal/userdata` → PASS.

---

## План 5 — Интеграция с playback и UI

**Files:** Create `modules/userdata/src/playback/progressTracker.ts`, `modules/userdata/src/ui/ContinueWatching.tsx`, `WatchlistButton.tsx`, `HistoryPage.tsx`, `ProfileSwitcher.tsx`, `ProfileManager.tsx`, `FamilyScreen.tsx`, `TorrentLibrary.tsx`; Create `modules/pairing/package.json`, `modules/pairing/src/pairingClient.ts`, `deviceStore.ts`, `qrPayload.ts`, `ui/PairingScreen.tsx`, `ScannerScreen.tsx`, `PairingStatus.tsx`, тесты; Modify Player API integration points.

### Task 5.1: Трекер прогресса

- [ ] Правила: писать не чаще 1 раза в 10 с и на pause/seek/stop; `completed=true` при ≥95% или титрах; resume при 2%<pos<95%; для сериала — ключ с `season/episode`; `profileId` берётся из активного профиля; `durationMs<=0` не писать.
- [ ] Тест: 10 тиков → ≤2 записи (10 с + pause); seek назад — LWW обновляет позицию; завершение → completed; offline → outbox растёт, UI не блокируется; смена профиля не пишет прогресс в чужой профиль.
- [ ] Run → PASS.

### Task 5.2: Continue Watching и resume

- [ ] Тест: список строится из локальной БД для активного профиля, обновляется после WS; клик → `resumePositionMs`; если источник (TorrServer) недоступен — состояние «источник недоступен», позиция сохраняется.
- [ ] Run → PASS.

### Task 5.3: Watchlist, история, оценки

- [ ] Тест: оптимистичное переключение watchlist + откат при `rejected`; история с фильтрами; данные изолированы по профилю; удаление элемента истории не удаляет прогресс (или удаляет — зафиксировать в ADR; по умолчанию не удаляет).
- [ ] Run → PASS.

### Task 5.4: Связка с TorrServer

- [ ] При старте playback: найти `torrentMediaLink` по `tmdbId/season/episode`; если нет — предложить поиск/добавление; после выбора сохранить `torrentSources` (device-local) и сопоставление с TMDB.
- [ ] Если для медиа несколько torrent media links — показать выбор (качество/размер/источник), запомнить `preferred`; ссылка без локальной копии помечается «нет на этом устройстве».
- [ ] `setViewed` в TorrServer (timecode) — опционально, только для локального источника, не источник истины.
- [ ] Тест: сопоставление torrentMediaLink ↔ TMDB; отсутствие источника → понятная ошибка; URL стрима строится из hash+fileIndex.
- [ ] Run → PASS.

### Task 5.5: Экран источников TorrServer

- [ ] Список источников: имя, `kind` (local/lan/cloud), статус (`ok`/`auth_required`/`self_signed`/`unreachable`), версия; кнопка «Обновить».
- [ ] Добавление: ручной URL; desktop/mobile/Android TV — mDNS-кандидаты; Tizen/webOS — нативный mDNS/SSDP-мост, если доступен, иначе «получить с телефона» (QR/пейринг) или список URL из аккаунта.
- [ ] On-device: статус локального экземпляра, запуск/остановка, выбор dataDir/лимита кэша, GPL-notice (если OMP распространяет бинарник).
- [ ] Тест: выбор источника сохраняется; ошибка auth показывает ввод кредов; self-signed требует подтверждения fingerprint; недоступный источник не блокирует остальной UI; на TV нет кнопки «установить TorrServer».
- [ ] Run → PASS.

### Task 5.6: Переключатель и менеджер профилей

- [ ] `ProfileSwitcher`: текущий профиль, список, «Семейный» (только для adult), создание/редактирование; для `kids` — бейдж и ограничения; PIN-запрос, если включён.
- [ ] `ProfileManager`: имя (валидация и проверка дубликата), kind, аватар, maturityRating, `familyVisible`; удаление с подтверждением и предупреждением об удалении данных; лимит 8.
- [ ] Тест: переключение меняет Continue Watching/историю/watchlist, но не библиотеку торрентов; активный профиль сохраняется после перезапуска; создание оффлайн попадает в outbox; `PROFILE_NAME_TAKEN` показывает понятную ошибку и не теряет введённые данные.
- [ ] Тест: семейный экран нельзя удалить/переименовать; kids не может переключиться на семейный; `familyVisible` скрывает профиль из семейного экрана сразу; удаление личного профиля не ломает другие.
- [ ] Run → PASS.

### Task 5.7: Библиотека торрентов

- [ ] Список: название, размер, категория, медиа-связь, доступность на источниках этого устройства, «нет локальной копии».
- [ ] Добавление: magnet/infohash/.torrent или из TorrServer; проверки формата; проверка наличия на источнике (`get`/`list`) до добавления; exact duplicate → «уже в библиотеке»; media duplicate → предупреждение и выбор preferred; fuzzy → предупреждение без слияния.
- [ ] Удаление: «удалить из библиотеки» (sync tombstone) и отдельно «удалить с TorrServer» (локальное действие, без sync) с разными подтверждениями.
- [ ] Тест: дубликаты не создают вторую запись; конфликт метаданных показывается; preferred сохраняется и синхронизируется; удаление из библиотеки не дергает TorrServer.
- [ ] Run → PASS.

### Task 5.8: Семейный экран

- [ ] `FamilyScreen`: Continue Watching, история и watchlist по профилям с `familyVisible=true`; бейджи профилей; фильтр по профилю; empty/loading/error/restricted состояния.
- [ ] Continue Watching: одна карточка на медиа, самый поздний прогресс; «Продолжить как [профиль]» переключает активный профиль (kids — PIN); если источник недоступен — «нет локальной копии».
- [ ] История: объединённая лента; фильтр; переход к профилю. Watchlist: объединение, read-only; добавление/удаление — через профиль-владелец.
- [ ] Тест: два профиля смотрят один фильм → одна карточка с более поздним прогрессом; `familyVisible=false` скрывает; kids не видит семейный экран; действия не пишут под `FAMILY_PROFILE_ID`; после sync двух устройств агрегат совпадает.
- [ ] Run → PASS.

### Task 5.9: QR-пейринг TV ↔ телефон/десктоп

- [ ] `pairingClient.ts`: `startPairing` (сохраняет TV-only `pollSecret` из ответа), `pollPairing` (backoff/interval, отправляет `pollSecret` в `X-Pairing-Secret`), `approvePairing`, `cancelPairing`, `listDevices`, `revokeDevice`; `qrPayload.ts` — парсинг/валидация `omp://pair?...` (v, id, code, api), запрет неизвестных/опасных схем.
- [ ] `deviceStore.ts`: device token только в Keychain/Keystore (не IndexedDB); тест: токен не попадает в логи/IndexedDB/export; revoke очищает токен и запускает повторный пейринг.
- [ ] `PairingScreen` (TV): QR + `userCode`, таймер TTL, статусы `pending/approved/expired/cancelled`, повтор, отмена; после approve — сохранение device token и запуск sync.
- [ ] `ScannerScreen` (телефон/десктоп): сканирование QR (камера), fallback — ручной код; показывает имя/платформу TV, выбор профиля, опционально выбор источника TorrServer; подтверждение/отмена.
- [ ] `PairingStatus`: успех/ошибка/истёк код; после пейринга — список устройств и отзыв.
- [ ] Тест: QR без секретов; polling без `pollSecret` → 404 и «обновите QR»; истёкший код → «обновите QR»; повторный approve → ошибка; чужой профиль недоступен; после revoke TV получает 401 и предлагает пейринг заново.
- [ ] Тест: пейринг синхронизирует профили/данные, но не передаёт пароль TorrServer; `sourceUrl` появляется как кандидат и требует пароль; после пейринга `activeProfileId` выбирается локально, но не синхронизируется.
- [ ] Run → PASS.

---

## План 6 — Платформы, приватность, релиз

- [ ] Windows/macOS: smoke с TorrServer на loopback (managed sidecar и внешний экземпляр) и LAN; проверка Basic/self-signed; port fallback.
- [ ] Android Phone: LAN TorrServer; on-device — только если выбранная форма (A/B/C) реализована и одобрена; Android TV: **только** LAN/Cloud, ручной URL/QR; проверить квоту IndexedDB.
- [ ] iOS: LAN TorrServer; on-device — только после юридического решения по GPL и с iOS 18+; по умолчанию без встраивания; проверить ATS-исключение для локальной сети (`NSAllowsLocalNetworking`), не глобальный `NSAllowsArbitraryLoads`.
- [ ] Tizen 4/webOS 4: только LAN/Cloud (TorrServer на TV не устанавливается); лимит истории (например, 1000 событий), деградация без WS (polling); discovery — нативный mDNS/SSDP-мост, иначе QR-пейринг/cloud/ручной URL.
- [ ] Android TV/Tizen/webOS: QR-пейринг с телефоном/десктопом (backend device code), получение device token, выбор профиля, опциональная передача URL TorrServer без пароля; отзыв устройства.
- [ ] Проверка discovery: mDNS-экземпляр находится на desktop/mobile/Android TV; на Tizen/webOS — через нативный мост или QR/cloud; недоверенный экземпляр не получает креды автоматически.
- [ ] Профили: создание/переключение/удаление на всех платформах; виртуальный семейный экран (`kind=family`) и `familyVisible`; лимит 8 личных; поведение при конфликте имени; PIN (если включён); дети.
- [ ] Торренты: дубликаты (exact/media/fuzzy) на desktop и TV; синхронизация библиотеки между двумя устройствами; «нет локальной копии»; удаление из библиотеки vs с TorrServer.
- [ ] Экспорт/импорт данных (включая профили и торренты), удаление аккаунта, документация для пользователя (что синхронизируется, что нет; какие платформы поддерживают on-device).
- [ ] Security review: креды, TLS fingerprint, TLS-only credentials (креды/токены только по HTTPS, минимум TLS 1.2, кроме loopback), политика пересылки credentials на редиректах (strip `Authorization`, запрет HTTPS→HTTP), TV-only `pollSecret` пейринга (CSPRNG, энтропия ≥256 бит), `/stream` без auth, логи.
- [ ] Обновить `docs/knowledge/`: Platform Strategy (TorrServer-матрица), Security Principles (LAN-сервисы), API Strategy (sync-контракт), Roadmap.

## Verification Matrix

| Проверка | Команда | Ожидание |
|---|---|---|
| TorrServer adapter | `pnpm --filter @omp/torrserver test` | PASS |
| Discovery | `pnpm --filter @omp/torrserver test` | PASS |
| Local engine | `pnpm --filter @omp/torrserver test` | PASS |
| User data store | `pnpm --filter @omp/userdata test` | PASS |
| Profiles | `pnpm --filter @omp/userdata test` | PASS |
| Torrent dedupe | `pnpm --filter @omp/userdata test` | PASS |
| Sync engine | `pnpm --filter @omp/userdata test` | PASS |
| Pairing client | `pnpm --filter @omp/pairing test` | PASS |
| Backend | `cd backend && go test ./...` | PASS |
| Backend profiles/torrents | `cd backend && go test ./internal/userdata` | PASS |
| Контрактные тесты TorrServer | nightly job | PASS |
| Квоты/эвикция | ручной тест на Tizen/webOS | ошибка обрабатывается, данные не теряются молча |
| Два устройства | ручной сценарий | профили, watchlist/progress, торренты сходятся; дублей нет |
| Дубликаты торрентов | ручной сценарий | exact → одна запись; media → предупреждение; fuzzy → без слияния |
| Профили | ручной сценарий | семейный экран + личные, лимит 8, удаление не ломает другие |
| Семейный экран | ручной сценарий | агрегат совпадает на двух устройствах, `familyVisible` действует, read-only |
| QR-пейринг TV | ручной сценарий (Tizen/webOS/Android TV + телефон) | TV получает сессию и данные, пароль TorrServer не передаётся, revoke работает |

## Risks

1. **GPL-3.0**: встраивание/бандлинг делает приложение derivative work; iOS static link + App Store 5.2.3 — блокер. Сетевой режим минимален по риску; managed install требует юридической проверки conveyance; embedded — только после ADR.
2. **iOS 18** при встраивании TorrServerKit — поднимает минимальную версию ОС; поэтому embedded не входит в v1.
3. **Android exec/embedded** — внешний бинарник ненадёжен, готового AAR нет; on-device на Android возможен только после spike и решения.
4. **Установка на TV** — технически невозможна (Tizen/webOS) или не поддерживается (Android TV); UI должен это явно объяснять.
5. **IndexedDB eviction/quota** на TV и в WebView — нужен экспорт/бэкап и лимиты.
6. **Конфликты LWW** — редкая потеря «одновременной» правки; приемлемо для v1, документировать.
7. **`/stream` без auth** — в LAN поток доступен любому, кто знает hash; предупредить пользователя, рекомендовать Basic и изолированную сеть.
8. **Обнаружение недоверенных экземпляров** — mDNS может указывать на чужой/вредоносный сервис; не отправлять креды автоматически, TLS fingerprint, явный выбор.
9. **Порт 8090 занят** — fallback 8091..8100, иначе понятная ошибка; не убивать чужой процесс.
10. **TorrServer API не версионирован** — контрактные тесты и feature detection.
11. **Приватность истории и библиотеки** — история, профили и infohash могут указывать на контент; retention, удаление, запрет логов, шифрование БД/бэкапов.
12. **Синхронизация infohash** — юридический/приватностный риск (пиратский контент); минимизация полей, отказ от magnet/трекеров по умолчанию, возможность отключить sync библиотеки.
13. **Ошибочное слияние дубликатов** — fuzzy-проверка только предупреждает; exact — по infohash; media duplicate разрешён, чтобы не терять качества/языки.
14. **Семейный экран** — агрегация данных личных профилей может показать неожиданный контент; `familyVisible=false` по умолчанию для kids, семейный экран только для adult, read-only, без собственных записей.
15. **Удаление профиля** — необратимая потеря данных после retention; обязательное подтверждение и экспорт.
16. **PIN детей** — 4-значный PIN офлайн-хеш легко перебрать; Argon2id, rate limit, рекомендация 6+ цифр, PIN не заменяет серверную авторизацию.
17. **Размер библиотеки** — сотни торрентов × несколько устройств; лимит батча, пагинация, квота IndexedDB.
18. **Нет source-ссылок на другом устройстве** — запись синхронизирована, но поток недоступен; UI должен показывать «нет локальной копии» и не пытаться стримить с чужого сервера.
19. **QR-пейринг** — фишинг/подмена QR, перехват `userCode`; TTL, одноразовость, rate limit, показ имени/платформы устройства, подтверждение на телефоне, revocable device token, TV-only `pollSecret` для polling (без него 404).
20. **Device token на TV** — долгоживущий токен на общем устройстве; ограниченный scope, revoke в аккаунте, истечение, не даёт доступа к смене пароля/платежам.
21. **TV discovery** — mDNS/SSDP на Tizen/webOS зависит от прошивки и нативного моста; при недоступности — только QR/cloud/manual URL, это нужно явно объяснять, а не «вечный спиннер».
22. **Android TV NsdManager** — требует `MulticastLock` и разрешений; без него discovery не работает; проверять на реальных приставках. 

## Open Decisions

1. PIN/родительский контроль в v1: обязателен, опционален или отложен? Влияет на `pinHash`, UI и офлайн-проверку.
2. Семейный экран: агрегат личных профилей с `familyVisible=true` (выбрано) — уточнить правила агрегации Continue Watching и сортировку; отдельный общий профиль-хранилище отклонён.

## Новые открытые вопросы (TV/QR)

1. Android TV: mDNS через `NsdManager` в нативной обёртке — подтвердить, что WebView-часть получает список через мост, а не сканирует сама.
2. Tizen: доступен ли native DNSSD в сервисном приложении на целевых прошивках (Tizen 4+)? Если нет — только QR/cloud/ручной URL.
3. webOS: есть ли SSDP/Luna-сервис для discovery на webOS 4+? Нужен ли нативный модуль?
4. QR-пейринг: обязателен ли backend на первом запуске TV или допустим локальный режим без аккаунта?
5. Передавать ли `sourceUrl` в QR/пейринге по умолчанию или только по явному выбору пользователя?
6. Срок жизни и политика отзыва device token (TV): 30/90 дней, до ручного отзыва?
7. Ограничение числа сопряжённых устройств на аккаунт?
8. Показывать ли на TV список профилей до пейринга (профиль выбирается на телефоне) или после?
3. Синхронизировать ли magnet-ссылки и трекеры? По умолчанию нет; включение увеличивает приватностный риск и размер.
4. Предпочтительный торрент: общий на аккаунт (выбрано) или per-profile? Per-profile усложняет media links.
5. Лимит личных профилей: 8 (предложено) или больше?
6. Retention: профили — 30 дней, торренты/history tombstones — 90 дней (предложено); подтвердить.
7. Fuzzy-дубликаты: только предупреждение (выбрано) или опциональное ручное слияние?
8. Стриминг с TorrServer другого устройства (через backend/relay) — вне v1; нужно ли вообще?
9. Источник `maturityRating` для детских профилей: TMDB certification по стране, возрастной рейтинг OMP или ручная настройка?
10. Синхронизировать ли URL источников (без паролей) — удобно для TV, но раскрывает топологию сети.
11. Playback-настройки (аудио/субтитры/качество/скорость): синхронизировать на аккаунт или держать per-device?
12. Синхронизировать ли поисковую историю (приватность против удобства)?
13. Синхронизировать ли «просмотрено» по эпизодам отдельно от `progress`?

## Non-goals

- Установка TorrServer на Tizen, webOS и Android TV.
- Встроенная библиотека (iOS XCFramework, Android AAR) в v1 — только после юридического заключения по GPL и ADR.
- OMP Cloud-прокси TorrServer.
- Фоновый сервер в мобильном приложении без разрешения ОС.
- Отдельный общий профиль-хранилище (в v1 — виртуальный семейный экран-агрегат, без собственных данных).
- Прямой mDNS-скан из браузерного контекста Tizen/webOS без нативного моста.
- Прямой LAN-пейринг как основной путь (только fallback, если включён).
- Стриминг с TorrServer другого устройства/relay.
- Автоматическое слияние похожих, но разных торрентов.
- Синхронизация magnet-ссылок и трекеров по умолчанию.
- CRDT-синхронизация.
- Оффлайн-скачивание медиа.
