# TorrServer Integration + Device User Data + Sync — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended for multi-phase work) or superpowers:executing-plans (for single-phase work). Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Подключить OMP к TorrServer в двух режимах — на самом устройстве (desktop/mobile) и по сети (LAN/Cloud), с автоматическим поиском запущенных экземпляров; на TV TorrServer не устанавливается. Хранить пользовательские данные (история, позиция просмотра, watchlist и др.) в локальной базе на устройстве и синхронизировать их между устройствами одного аккаунта. Встраивание GPL-кода — только после отдельного юридического решения.

**Architecture:** TorrServer подключается по HTTP API; экземпляр может работать на самом устройстве (loopback) или в сети (LAN/Cloud). На Tizen/webOS TorrServer не устанавливается — TV работает только с сетевым экземпляром. Обнаружение — mDNS `_torrserver._tcp` там, где есть нативный доступ к сети, иначе ручной URL/QR. Клиент хранит пользовательские данные локально в IndexedDB за интерфейсом `UserDataStore` (SQLite — возможное расширение для кэша, не для синхронизируемых данных в v1). Синхронизация — server-authoritative: локальная outbox-очередь, push операций с идемпотентными `opId`, pull по монотонному `seq` аккаунта, LWW на сервере, tombstones; WebSocket — только уведомление «есть изменения». Backend — Go-домен `userdata` в монолите.

**Tech Stack:** TypeScript, Preact, IndexedDB (тонкая обёртка, без тяжёлых ORM), Go 1.27, PostgreSQL, Redis (rate limit/кэш), OpenAPI 3.1, JSON Schema, vitest, `fake-indexeddb`, testcontainers.

**Spec:** `docs/knowledge/07-Integrations/TorrServer Integration.md`, `docs/knowledge/11-ADR/ADR-015..018`, `docs/knowledge/06-Backend/User Data and Sync.md` (создаются в Phase 0). До их появления спецификацией считается этот документ.

## Утверждённые допущения (проверить владельцем)

1. TorrServer поддерживается в двух режимах: **на устройстве** (loopback, `127.0.0.1:8090`) и **в сети** (LAN/Cloud). На Tizen/webOS TorrServer не устанавливается; TV подключается только к сетевому экземпляру.
2. На устройстве допустимы три формы, выбор фиксируется ADR: (a) пользователь установил TorrServer сам, OMP подключается к loopback; (b) OMP управляет загрузкой/запуском официального релиза (managed install); (c) встроенная библиотека (iOS XCFramework, Android-аналог) — только после юридического решения по GPL.
3. Обнаружение экземпляров — mDNS `_torrserver._tcp` (Bonjour) на платформах с нативным сетевым доступом; на TV — ручной URL или QR, без mDNS.
4. Локальная БД — IndexedDB на всех платформах в v1; SQLite рассматривается позже и только для кэша каталога/метаданных.
5. Синхронизация — server-authoritative LWW + outbox + cursor, без CRDT.
6. Синхронизируются только пользовательские данные; учётные данные TorrServer и привязки к торрентам остаются на устройстве.
7. Профили (family/kids) — не в v1; модель предусматривает `profile_id`, но UI один профиль.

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

| Платформа | На устройстве | Сеть | Обнаружение | Локальная БД | Синхронизация |
|---|---|---|---|---|---|
| Windows/macOS | да: sidecar/managed или установленный пользователем (loopback) | LAN/Cloud | mDNS + loopback + ручной URL | IndexedDB (WebView) | да |
| Android Phone | да только при наличии engine (AAR/exec spike), иначе нет | LAN/Cloud | mDNS (NsdManager) + ручной URL | IndexedDB (WebView) | да |
| Android TV | **нет** | LAN/Cloud | ручной URL/QR (mDNS — через нативный слой, если он есть) | IndexedDB | да |
| iOS | да: XCFramework, iOS 18+, только после решения по GPL | LAN/Cloud | mDNS (NWBrowser) + ручной URL | IndexedDB (WKWebView) | да |
| Tizen 4+ | **нет** | только LAN/Cloud | ручной URL/QR | IndexedDB | да (малый объём) |
| webOS 4+ | **нет** | только LAN/Cloud | ручной URL/QR | IndexedDB | да |

Не поддерживается в v1: установка TorrServer на любом TV (Android TV, Tizen, webOS); фоновый сервер в мобильном приложении без явного решения; mDNS-обнаружение из браузерного контекста Tizen/webOS (невозможно без нативного моста).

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
- TV: mDNS из браузера недоступен → ручной URL, QR с телефона (только URL, без пароля) или синхронизированный список URL без секретов; пароль вводится на TV.
- Опционально: subnet probe только desktop/mobile, opt-in, порт 8090, таймаут, не по умолчанию.
- Безопасность: найденные экземпляры недоверенные; не отправлять креды автоматически; self-signed TLS — только по подтверждению fingerprint; автоподключение без действия пользователя запрещено.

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

Обязательные: позиция просмотра (`progress`), история (`history`), watchlist.
Кандидаты в тот же протокол: избранное, оценки, пользовательские списки, playback-настройки (аудио/субтитры/качество/скорость), «просмотрено» по эпизодам, поисковая история (опционально, с приватностью).
Не синхронизируются: URL и Basic-креды TorrServer, TLS-fingerprint, привязки infohash→файл (могут быть недоступны на другом устройстве), кэши каталога и картинок, outbox, курсор синхронизации.

## Data Model

### Синхронизируемые сущности (логическая модель)

```
progress   key: (profileId, mediaType, tmdbId, season, episode)
           fields: positionMs, durationMs, completed, updatedAt(serverSeq)
history    key: eventId (uuid)
           fields: profileId, mediaType, tmdbId, season, episode, positionMs,
                   durationMs, completed, startedAt, endedAt, deviceId
watchlist  key: (profileId, mediaType, tmdbId)
           fields: addedAt, deleted(bool), updatedAt(serverSeq)
favorites  key: (profileId, mediaType, tmdbId)   fields: addedAt, deleted
ratings    key: (profileId, mediaType, tmdbId)   fields: value(1..10), deleted
lists      key: listId (uuid)                    fields: name, createdAt, deleted
listItems  key: (listId, mediaType, tmdbId)      fields: addedAt, deleted
prefs      key: (profileId, key)                 fields: valueJson, deleted
```

`mediaType ∈ {movie, tv}`; `episode = 0` для фильмов; `season = 0` для фильмов. `tmdbId` — единственный идентификатор медиа (решение «только TMDB»).

### Устройство (IndexedDB, база `omp-userdata`)

Stores: `meta`, `progress`, `history`, `watchlist`, `favorites`, `ratings`, `lists`, `listItems`, `prefs`, `outbox`, `syncState`, `torrserverSources`, `torrentRefs`, `imageCache`.

- `meta`: `{ key: "schemaVersion" | "accountId" | "deviceId", value }`.
- `outbox`: `{ opId, entity, entityKey, fields, deleted, clientTime, attempts, nextAttemptAt }`.
- `syncState`: `{ accountId, cursor, lastSyncAt, fullResyncRequired }`.
- `torrserverSources` (device-local): `{ sourceId, kind: "local"|"lan"|"cloud", instanceName, baseUrl, discovery: "manual"|"mdns"|"loopback", version, basicUser, secretRef, tlsFingerprint, lastSeenAt, label }`. Сам пароль — в Keychain/Keystore, не в IndexedDB. URL-адреса могут синхронизироваться списком (без секретов), если включено; пароли — никогда.
- `torrentRefs` (device-local): `{ refId, sourceId, hash, fileIndex, title, tmdbId?, season?, episode? }`.
- `imageCache`: только постеры/кадры с TTL и лимитом байт (см. отдельный план каталога).

Индексы: `history.byStartedAt`, `progress.byUpdated`, `outbox.byNextAttempt`, `watchlist.byAddedAt`.

Миграции: версионирование `onupgradeneeded`, шаги `v1→v2…` только additive, старые данные не удаляются без явной миграции; при несовместимости — экспорт и пересоздание (описано в docs).

### Backend (PostgreSQL)

```
user_progress(id uuid pk, account_id uuid, profile_id uuid null, media_type text,
              tmdb_id int, season int, episode int, position_ms bigint, duration_ms bigint,
              completed bool, seq bigint, updated_at timestamptz,
              unique(account_id, profile_id, media_type, tmdb_id, season, episode))
user_history(id uuid pk, account_id uuid, profile_id uuid null, media_type text, tmdb_id int,
             season int, episode int, position_ms bigint, duration_ms bigint, completed bool,
             started_at timestamptz, ended_at timestamptz, device_id text,
             seq bigint, unique(account_id, id))
user_watchlist(... same key ..., added_at, deleted bool, seq bigint)
user_favorites / user_ratings / user_lists / user_list_items / user_prefs
sync_seq(account_id uuid pk, last_seq bigint not null default 0)
sync_ops(account_id uuid, op_id uuid, applied_seq bigint, created_at, primary key(account_id, op_id))
devices(id uuid pk, account_id uuid, name text, platform text, last_seen_at timestamptz)
```

`seq` выдаётся в транзакции через `UPDATE sync_seq SET last_seq = last_seq + 1 RETURNING last_seq`. Индексы `(account_id, seq)` на каждой синхронизируемой таблице. Tombstones (`deleted=true`) хранятся 90 дней, затем purge job.

## Sync Protocol (контракт)

- `POST /v1/sync/push`
  body: `{ deviceId, ops: [{ opId: uuid, entity, entityKey, fields, deleted?, clientTime }] }`
  response: `{ results: [{ opId, status: "applied"|"conflict"|"rejected", seq?, server? }], cursor }`
- `GET /v1/sync/pull?cursor=<seq>&limit=<n>`
  response: `{ changes: [{ entity, entityKey, fields, deleted, seq }], nextCursor, hasMore }`
- `POST /v1/sync/bootstrap` — полный снапшот (эквивалент `cursor=0`); используется при потере курсора или новой установке.
- `GET /v1/sync/state` — `{ cursor, devices, serverTime }`.
- `WS /v1/events` — `userdata.changed { seq }`; клиент делает pull.

Правила:
1. `seq` — единственный порядок; клиентские часы не используются для разрешения конфликтов (только информационно).
2. Один op = одна сущность; `opId` идемпотентен (повтор возвращает тот же `applied_seq`).
3. LWW: применяется последний по `seq`; `conflict` возвращается, если клиент прислал устаревшую правку с `baseSeq` (опционально) — клиент принимает серверное значение.
4. `history` — append-only, дедупликация по `eventId`; повторный push не создаёт дубль.
5. Tombstones: удаление — это запись с `deleted=true` и новым `seq`; pull доставляет её; физическая чистка через 90 дней.
6. Если `cursor < min(retained_seq)`, сервер возвращает `full_resync_required`, клиент делает bootstrap.
7. Push принимает только `entityKey` в каноническом виде; неизвестная сущность → `rejected` с кодом.

## План 0 — Решения и документация

### Task 0.1: Research TorrServer

**Files:** Create `docs/knowledge/15-Research/TorrServer Integration.md`

- [ ] Зафиксировать лицензию, платформы, API, ограничения (iOS 18, Android exec, Tizen/webOS), unauthenticated `/stream`.
- [ ] Зафиксировать mDNS `_torrserver._tcp`, TXT-поля, `EnableBonjour`, embedded-kit (`StartServer`, только loopback) и отсутствие Android AAR.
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

- [ ] Decision: server-authoritative LWW + outbox + cursor + tombstones; без CRDT.
- [ ] Consequences: простота и TV-совместимость ценой редких потерь «одновременных» правок; полный resync при разрыве курсора.
- [ ] Privacy: история просмотров — персональные данные; retention, удаление аккаунта, запрет логов с историей.

### Task 0.5: ADR-018 TorrServer Discovery and Local Engine

**Files:** Create `docs/knowledge/11-ADR/ADR-018 TorrServer Discovery and Local Engine.md`; Modify `Decision Log`.

- [ ] Decision: mDNS `_torrserver._tcp` + loopback probe + ручной URL; TV — ручной URL/QR/список URL без секретов; опциональный subnet probe только desktop/mobile.
- [ ] Decision: жизненный цикл локального экземпляра (порт, dataDir, запуск/остановка, health, обновления, checksum, GPL notice), если выбран режим A/B/C.
- [ ] Security: недоверенные найденные экземпляры, никаких автоматических кредов, TLS fingerprint.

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
- [ ] Реализовать; Run: `pnpm --filter @omp/torrserver test` → PASS.

### Task 1.2: Клиент API

- [ ] Тесты на fake transport: точные пути/методы/тела (`/torrents` add/list/get/rem/drop; `/viewed` set/list), таймаут, 5xx → retry ≤2, 401 → auth error, 404 → not found, невалидный JSON → error.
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

**Files:** Create `modules/userdata/package.json`, `src/store.ts`, `src/schema.ts`, `src/migrations.ts`, `src/outbox.ts`, `src/store.test.ts`, `src/migrations.test.ts`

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

- [ ] Тест: `exportAll` → `importAll` в чистую БД даёт эквивалент; импорт не трогает `torrserverSources`; при `QuotaExceededError` — понятная ошибка и предложение очистить кэш картинок.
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

- [ ] Тест: 3 ops → один push; `applied` → ack и удаление из outbox; `conflict` → применяется `server`-состояние, op удаляется; `rejected` → op удаляется с логом причины; сеть упала → ops остаются, `attempts++`, backoff растёт экспоненциально.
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

---

## План 4 — Backend `userdata` (Go)

**Files:** Create `backend/internal/userdata/model.go`, `service.go`, `handler.go`, `seq.go`, `migrations/0002_userdata.sql`, тесты

**Interfaces:**
```go
type Service struct{ /* repo, seq */ }
func (s *Service) Push(ctx context.Context, accountID uuid.UUID, req PushRequest) (PushResponse, error)
func (s *Service) Pull(ctx context.Context, accountID uuid.UUID, cursor int64, limit int) (PullResponse, error)
func (s *Service) Bootstrap(ctx context.Context, accountID uuid.UUID) (BootstrapResponse, error)
```

### Task 4.1: Схема и последовательность

- [ ] Миграция: таблицы из Data Model, индексы `(account_id, seq)`, `sync_seq`, `sync_ops`, `devices`.
- [ ] Тест: два параллельных push получают разные `seq` без разрывов; `seq` монотонен на аккаунт; другой аккаунт начинает с 1.

### Task 4.2: Push/Pull

- [ ] Тест: идемпотентность `opId`; LWW по `seq`; `history` append-only; tombstone доставляется в pull; неизвестная сущность → `rejected`; лимит батча (например, 200) и тела (256 KiB); `cursor` больше `last_seq` → пустой ответ.
- [ ] Run: `cd backend && go test ./internal/userdata` → PASS.

### Task 4.3: Auth, rate limit, WS

- [ ] `account_id` только из сессии (ADR-005); rate limit на push (например, 60/мин); WS-уведомление `userdata.changed {seq}` после коммита; аудит удаления данных.
- [ ] Тест: запрос без сессии → 401; чужой `account_id` в теле игнорируется; WS-событие приходит после успешного push.

### Task 4.4: Privacy

- [ ] `DELETE /v1/userdata` — удаление всех данных аккаунта (кроме агрегатов биллинга), идемпотентно; тест: после удаления pull/bootstrap пусты, `sync_ops` очищены.
- [ ] Логи не содержат `tmdbId`/историю (тест на редактирование).

---

## План 5 — Интеграция с playback и UI

**Files:** Create `modules/userdata/src/playback/progressTracker.ts`, `modules/userdata/src/ui/ContinueWatching.tsx`, `WatchlistButton.tsx`, `HistoryPage.tsx`; Modify Player API integration points.

### Task 5.1: Трекер прогресса

- [ ] Правила: писать не чаще 1 раза в 10 с и на pause/seek/stop; `completed=true` при ≥95% или титрах; resume при 2%<pos<95%; для сериала — ключ с `season/episode`; `durationMs<=0` не писать.
- [ ] Тест: 10 тиков → ≤2 записи (10 с + pause); seek назад — LWW обновляет позицию; завершение → completed; offline → outbox растёт, UI не блокируется.
- [ ] Run → PASS.

### Task 5.2: Continue Watching и resume

- [ ] Тест: список строится из локальной БД, обновляется после WS; клик → `resumePositionMs`; если источник (TorrServer) недоступен — состояние «источник недоступен», позиция сохраняется.
- [ ] Run → PASS.

### Task 5.3: Watchlist, история, оценки

- [ ] Тест: оптимистичное переключение watchlist + откат при `rejected`; история с фильтрами; удаление элемента истории не удаляет прогресс (или удаляет — зафиксировать в ADR; по умолчанию не удаляет).
- [ ] Run → PASS.

### Task 5.4: Связка с TorrServer

- [ ] При старте playback: найти `torrentRef` по `tmdbId/season/episode`; если нет — предложить поиск/добавление; после выбора сохранить `refId` в `torrentRefs` (device-local) и сопоставление с TMDB.
- [ ] `setViewed` в TorrServer (timecode) — опционально, только для локального источника, не источник истины.
- [ ] Тест: сопоставление torrentRef ↔ TMDB; отсутствие источника → понятная ошибка; URL стрима строится из hash+fileIndex.
- [ ] Run → PASS.

### Task 5.5: Экран источников TorrServer

- [ ] Список источников: имя, `kind` (local/lan/cloud), статус (`ok`/`auth_required`/`self_signed`/`unreachable`), версия; кнопка «Обновить».
- [ ] Добавление: ручной URL; для desktop/mobile — найденные mDNS-кандидаты; на TV — ввод URL пультом и QR (только URL, без пароля).
- [ ] On-device: статус локального экземпляра, запуск/остановка, выбор dataDir/лимита кэша, GPL-notice (если OMP распространяет бинарник).
- [ ] Тест: выбор источника сохраняется; ошибка auth показывает ввод кредов; self-signed требует подтверждения fingerprint; недоступный источник не блокирует остальной UI.
- [ ] Run → PASS.

---

## План 6 — Платформы, приватность, релиз

- [ ] Windows/macOS: smoke с TorrServer на loopback (managed sidecar и внешний экземпляр) и LAN; проверка Basic/self-signed; port fallback.
- [ ] Android Phone: LAN TorrServer; on-device — только если выбранная форма (A/B/C) реализована и одобрена; Android TV: **только** LAN/Cloud, ручной URL/QR; проверить квоту IndexedDB.
- [ ] iOS: LAN TorrServer; on-device — только после юридического решения по GPL и с iOS 18+; по умолчанию без встраивания; проверить ATS-исключение для локальной сети (`NSAllowsLocalNetworking`), не глобальный `NSAllowsArbitraryLoads`.
- [ ] Tizen 4/webOS 4: только LAN/Cloud (TorrServer на TV не устанавливается); лимит истории (например, 1000 событий), деградация без WS (polling); ввод URL без mDNS.
- [ ] Проверка discovery: mDNS-экземпляр находится на desktop/mobile; на TV — ручной URL; недоверенный экземпляр не получает креды автоматически.
- [ ] Экспорт/импорт данных, удаление аккаунта, документация для пользователя (что синхронизируется, что нет; какие платформы поддерживают on-device).
- [ ] Security review: креды, TLS fingerprint, `/stream` без auth, логи.
- [ ] Обновить `docs/knowledge/`: Platform Strategy (TorrServer-матрица), Security Principles (LAN-сервисы), API Strategy (sync-контракт), Roadmap.

## Verification Matrix

| Проверка | Команда | Ожидание |
|---|---|---|
| TorrServer adapter | `pnpm --filter @omp/torrserver test` | PASS |
| Discovery | `pnpm --filter @omp/torrserver test` | PASS |
| Local engine | `pnpm --filter @omp/torrserver test` | PASS |
| User data store | `pnpm --filter @omp/userdata test` | PASS |
| Sync engine | `pnpm --filter @omp/userdata test` | PASS |
| Backend | `cd backend && go test ./...` | PASS |
| Контрактные тесты TorrServer | nightly job | PASS |
| Квоты/эвикция | ручной тест на Tizen/webOS | ошибка обрабатывается, данные не теряются молча |
| Два устройства | ручной сценарий | watchlist/progress сходятся |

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
11. **Приватность истории** — персональные данные; retention, удаление, запрет логов.

## Open Decisions

1. Нужны ли профили (family/kids) в v1 — влияет на ключи и UI.
2. Синхронизировать ли поисковую историю (приватность против удобства).
3. Синхронизировать ли playback-настройки или держать их per-device.
4. Хранить ли `torrentRef` (infohash) на сервере для кросс-девайс resume (риск: приватность/пиратский контент) — рекомендация: нет.
5. Срок хранения tombstones и истории на сервере.
6. Кто владелец TorrServer Cloud и как он соотносится с upstream GPL (юридическая проверка).

## Non-goals

- Установка TorrServer на Tizen, webOS и Android TV.
- Встроенная библиотека (iOS XCFramework, Android AAR) в v1 — только после юридического заключения по GPL и ADR.
- OMP Cloud-прокси TorrServer.
- Фоновый сервер в мобильном приложении без разрешения ОС.
- CRDT-синхронизация.
- Оффлайн-скачивание медиа.
- Мультипрофильность в v1.
