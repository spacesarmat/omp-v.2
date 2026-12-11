---
type: audit
status: approved (владелец, 2026-12-11)
date: 2026-12-11
tags: [architecture, torrent, torrserver, rust, hybrid-engine, audit]
---

# Аудит: гибридный торрент-движок OMP v.2 (TorrServer + резервный локальный Rust Engine)

Основание: предложение владельца «OMP v.2 — Архитектура гибридного торрент-движка» (2026-12-11,
в чате; в репозитории отсутствует — см. §8.7) и решение владельца 2026-12-11:
**«встраиваем в мобильные приложения TorrServer — это лучший вариант; остальное (локальный Rust
Engine) будет запасным вариантом на будущее»**.

Область: только аудит. Исходный код, зависимости и конфигурация проекта не изменялись.
Документ — фактологическая основа для будущего полного ТЗ гибридного движка и проектов ADR (§7).

## 0. Метод и референции

- Рабочий checkout: worktree `omp-v.2-mobile`, ветка `feat/mobile-rn-skeleton`, HEAD `23256a4`
  (merge PR #18, = `origin/main` на дату аудита).
- Метод: (1) research-субагент по репозиторию — фактовый бриф с path:line-ссылками
  (`hybrid-audit-facts-repo.md`, ключевые утверждения лично перепроверены через shell);
  (2) личная web-верификация фактов о библиотеках и TorrServer (2026-12-11, источники §9).
- Входы предложения владельца: контракт `TorrentEngine` (§4 предложения), жизненный цикл задачи
  (§6), структура Rust workspace (§7), платформа-матрица (§8), хранение (§9), безопасность (§10),
  критерии приёмки TOR-001..016 (§12), 7 этапов (§13), открытые решения (§14).
- Связанные документы репозитория: план
  `docs/superpowers/plans/2026-12-08-torrserver-userdata-sync.md` (План 1, 927 строк),
  ADR-003/011/015/016/017/018/019/021/022/023, спеки `docs/knowledge/07-Integrations/`,
  research `docs/knowledge/15-Research/TorrServer Integration.md` и
  `docs/knowledge/15-Research/Media Player Candidates.md`,
  `docs/knowledge/14-Roadmap/Roadmap.md`,
  `docs/architecture/react-native-migration-audit.md` (RN-миграция, approved 2026-12-11).

## 1. Решения владельца (фиксация 2026-12-11)

- **D-A. Встраивание TorrServer в мобильные приложения (Android + iOS) — основной вариант.**
  Это направление **формы C** ADR-015 (embedded library), которая в настоящее время отложена
  «до отдельного юридического заключения по GPL-3.0 и отдельного ADR» (ADR-015 D3). Решение
  владельца меняет направление, но **не снимает гейты**: юридическое заключение GPL и риск
  App Store Guideline 5.2.3 остаются открытыми до их закрытия (§5.1, §8).
- **D-B. Локальный Rust Engine (кандидат librqbit) — запасной вариант на будущее.** Не входит в
  текущий план реализации; прототип (spike) — только при возврате к резервной ветке (§6, этап 3).
- **TV/desktop не затрагиваются:** TorrServer по сети, на TV не устанавливается (ADR-015 D1 —
  без изменений; платформа-матрица предложения владельца §8 с ней согласуется).
- Формализация: проект ADR-024 + поправка ADR-015 (§7). До одобрения ADR решения остаются
  входными ориентирами аудита (directional), а не утверждённой архитектурой.

## 2. Текущее состояние репозитория (факты)

### 2.1 TorrServer — только дизайн, кода нет

- План 1 (`2026-12-08-torrserver-userdata-sync.md`) определяет контракты: `TorrServerClient`
  (строки 432–447: `ping`, `getSettings`, `listTorrents`, `getTorrent`, `hasTorrent`,
  `addTorrent`, `removeTorrent`, `dropTorrent`, `getStat`, `buildStreamUrl(hash, fileIndex)` →
  `/stream?link&index&play`, `getViewed`, `setViewed`, `getSubtitles`), `DiscoveryProvider` /
  `DiscoveredInstance` / `DiscoveryService` (478–491), `LocalEngine` (506–513:
  `stopped|starting|running|failed`, `pickPort` 8090→8100, `ensureHealthy`), `TorrServerSourceStore`
  + `SecretStore` (470–471), `UserDataStore` (529–569), `SyncApi`/`SyncEngine` (636–646),
  IndexedDB `omp-userdata` (189–203), модульная раскладка `modules/torrserver|userdata|pairing`
  (425–428, 525, 755), backend Go `internal/userdata` (686–694).
- **Статус:** Phase 0 (ADR-015..021 + спеки) выполнена; **планы 1–6 — proposed, ноль реализаций**:
  grep по всем `*.{ts,tsx,js,mjs,go,json}` — 0 вхождений имён контрактов; `modules/` содержит
  только README; `backend/` — 6 README-скаффолдов, Go-кода нет.
- Факты об API TorrServer зафиксированы в плане (строки 26–39, «установленные факты 2026-12-08»)
  и research-доке: релиз `MatriX.152` (2026-11-27), порт 8090, `GET /echo`, `POST /torrents`
  (add/get/set/rem/list/drop/wipe), `GET /stream` (link/index/play), `GET /play/{hash}/{id}`,
  `POST /viewed`, `GET /stat`, `GET /subs/{hash}/{id}`, `GET /gst/{hash}/master.m3u8`;
  `/stream` и `/play` — **без Basic auth** (trust-model предупреждение обязательно);
  mDNS `_torrserver._tcp` (loopback исключён из анонса → loopback-probe 8090..8100).

### 2.2 Rust — полный greenfield

- 0 файлов `Cargo.toml`/`*.rs`/`.cargo`/`rust-toolchain` в git и filesystem (проверено
  2026-12-11); нет Rust-джобы в CI (`ci.yml`: jobs `architecture-checks`, `test`).
- Единственное предполагаемое использование Rust — crate `mdns-sd` для desktop mDNS (ADR-018 D2,
  Tauri); остальные упоминания (.gitignore:31, Platform Strategy.md:22, ADR-018:60, План 1:74,
  specs/2026-12-09-tz-client-desktop.md:21,36) — та же планируемая зависимость.
- Вывод: «Rust Core» из предложения владельца — новая технологическая ветка репозитория,
  требующая отдельного ADR (stack, toolchain, CI) и не покрываемая ADR-011 (core на TypeScript).

### 2.3 Клиент, mobile, Roadmap

- `apps/client`: TorrServer-кода нет — единственное упоминание, комментарий
  `apps/client/src/splash/phase.ts:21–23`. Настроек TorrServer нет.
- `apps/mobile/` не существует; план RN Фазы 2
  (`docs/superpowers/plans/2026-12-11-mobile-rn-phase2.md`) — untracked, не исполнен.
  Плеер/TorrServer в RN-аудите отложены в Фазу 5 (медиаплатформа).
- Roadmap: фазы Rust/hybrid-engine **нет**; Phase 3 — unchecked «Player API», «TorrServer
  Local/Cloud adapters» (строки 30–31); мобильная миграция — отдельная секция (59–62).

### 2.4 Architecture checks и будущее `core/rust/`

- `tools/ci/architecture-checks.mjs` (144 строки): 4 проверки — валидный JSON; UTF-8 без BOM
  только для `.md`/`.json` (`.rs`/`.toml` не проверяются); allowlist верхних каталогов
  (`apps, backend, contracts, core, docs, examples, infrastructure, modules, platform, plugins,
  tests, tools, test-app`; `target/` — в SKIP_DIRS); целостность ADR (Decision Log ↔ файлы).
- **Вывод:** вложенный `core/rust/` пройдёт все проверки (`core` в allowlist, содержимое не
  инспектируется); **верхний уровень `rust/` уронит проверку 3**. `pnpm-workspace.yaml` glob
  `core/*` каталог без `package.json` игнорирует (рекурсивные скрипты CI не затрагивает).
  Проверок import-границ в CI нет (Dependency Rules — aspiration, `Dependency Rules.md:15`).

## 3. Маппинг предложения владельца на существующие контракты

| Компонент предложения | Аналог в репозитории | Вывод |
|---|---|---|
| `TorrentEngine` trait (§4 предложения) | `TorrServerClient` (План 1, 432–447) | Пересечение ~70%: add/list/get/files/stat/stream-url/remove. Расхождения: `capabilities`, `health_check`, `pause`/`resume`, `select_files`, `remove(options)` — у TorrServer API частичные аналоги (`POST /torrents {action:set/rem/drop/wipe}`, `/settings`), пауза/возобновление и выбор файлов — специфика движков. **Единый контракт новый**; `TorrServerClient` становится одним из адаптеров |
| Torrent Engine Manager / Registry / Selector (§1, §5) | Нет аналога. `DiscoveryService` (План 1) выбирает *инстанс TorrServer*, а не *движок* | **Новый слой.** Выбор движка до добавления vs ошибка после добавления (правила §5 предложения) — в репозитории не проектировались |
| `MediaStream` (§11) | `buildStreamUrl(hash, fileIndex)` — чистая функция → `/stream?link&index&play` (План 1, 442, 460) | Расширить: MIME, размер, Range/seek, готовность начального участка (§11 предложения — критично), время жизни/закрытие. TorrServer `/stream` и rqbit `/torrents/{id}/stream/{file_idx}` (Range) — оба дают HTTP-URL для плеера |
| Жизненный цикл задачи (§6: `queued→resolving_metadata→downloading→ready_to_play→streaming→completed`, + `paused/checking/stalled/error/removing/removed`) | Пробы инстансов: `ok\|auth_required\|self_signed\|unreachable`; `LocalEngineStatus`: `stopped\|starting\|running\|failed` (План 1, 76, 507) | Разные уровни (инстанс движка vs задача). **Унифицированный набор статусов задачи новый**; `stalled` — вычисляемый (согласно предложению: не требовать от движка напрямую) |
| `TorrentId` ≠ info-hash (§4) | Канонический ключ библиотеки = `infohash` (ADR-019 D1; План 1, 269) | **Совместимо:** `TorrentId` — внутренний id задачи OMP; infohash — ключ библиотеки. Один торрент в двух движках = две задачи, одна запись библиотеки (merge по ADR-019 D2) |
| Rust workspace `core/rust/crates/*` (§7) | Нет (greenfield, §2.2) | Проходит architecture-checks при вложенности в `core/` (§2.4). ADR-011 D5 (чистый TS в `core/*`/`contracts/*`) не нарушается: Rust — отдельный стек вне pnpm-пакетов. Нужен свой ADR + решение о CI-джобе |
| Контракт как `pub trait` в Rust (§4) | Конвенция репозитория: JSON Schema (draft 2020-12) как source of truth, TS-типы генерируются, «контракты должны быть переиспользуемы между языками» (ADR-011 D2) | **Рекомендация аудита:** единый `TorrentEngine`-контракт оформить в `contracts/` (JSON Schema + TS-типы), Rust-реализация следует той же схеме — иначе контракт уедет в Rust-специфику и потеряет переиспользование (Go backend, TS-адаптер) |
| Torrent Storage / состояние задач в локальной БД (§9) | `UserDataStore` + IndexedDB `omp-userdata` (ADR-016); mobile — SQLite за тем же интерфейсом (ADR-023 D1); device-local stores | Переиспользуемо: состояние задач — device-local сущность (не sync, ADR-017); engine-internal session storage (librqbit `SessionPersistenceConfig`) — внутреннее дело движка, не OMP-хранилище. Разграничение «задача vs данные» (TOR-012) уже есть в ADR-019 D11 (`deleted` ≠ удаление с TorrServer) |
| Безопасность (§10: loopback, токен доступа, SSRF, секреты вне логов, лимиты) | Security-модель ADR-015 (90–107) / ADR-018 (94–101): loopback-only, creds только в secure storage (`secretRef`), self-signed только после fingerprint-подтверждения, discovered-инстансы недоверены, авто-подключение запрещено | **Совпадает, усиливает** — не конфликт. Новые пункты предложения (токен локального stream, лимиты задач/размера, защита от path traversal в именах файлов) — добавить в ADR-024 |
| Платформа-матрица §8 (mobile — TorrServer + локальный движок; TV — только TorrServer) | ADR-015 D1 (TV — network-only), ADR-022 (mobile stack) | С матрицей **согласуется**; колонка «локальный Rust Engine: Да» для mobile отложена решением D-B (резерв) |

## 4. Матрица совместимости с утверждёнными ADR

| ADR | Что утверждает | Влияние гибрида | Что нужно |
|---|---|---|---|
| ADR-003 | `TorrServerLocalAdapter` / `TorrServerCloudAdapter`; Cloud — только с активной подпиской (entitlement на backend) | Конфликта нет; гибрид добавляет измерение «тип движка» поверх local/cloud | Без изменений |
| ADR-015 | D1: network на всех платформах, TV не устанавливает; D2: on-device — desktop form B, Android form A «только если есть engine», iOS network-only до формы C; D3: форма C отложена до legal conclusion GPL + отдельного ADR; D4: OMP не распространяет бинарник до conveyance-заключения | **Решение D-A владельца переводит направление к форме C** → D2/D3 требуют поправки; GPL-гейт (legal opinion) остаётся открытым до получения заключения | Поправка ADR-015 D2/D3 + ADR-024 (§7); статус legal opinion зафиксировать явно |
| ADR-016 (+ поправка ADR-023 для mobile) | `UserDataStore` interface; IndexedDB v1; mobile — SQLite/Storage backings за теми же интерфейсами; secrets только secure storage | Переиспользуемо для состояния задач; device-local split уже определён | Без изменений; уточнение «task state — device-local, не sync» в ADR-024 |
| ADR-017 | Server-authoritative LWW sync; torrent-библиотека sync-ится; magnets/trackers не sync-ятся по умолчанию | Состояние торрент-задач (прогресс загрузки на устройстве) — device-local; в sync не передаётся | Уточнение в ADR-024 (граница sync/device-local для task state) |
| ADR-018 | Discovery: loopback-probe 8090..8100 + mDNS + manual; 4 платформенные mDNS-реализации за `DiscoveryProvider`; lifecycle локального движка (порт/dataDir/health/restart/backoff) | Переиспользуется **как есть** для инстансов TorrServer. Локальный Rust Engine в discovery не участвует (не говорит по протоколу TorrServer); выбор движка — отдельный слой (Engine Manager) | Без изменений |
| ADR-019 | Канонический ключ = infohash (btih lowercase hex); merge по infohash; source refs device-local (`torrentSources`: sourceId/availability/fileIndex) | Работает для обоих движков. Измерение «движок» естественно ложится на `torrentSources` (sourceId уже есть) | Опционально: поле `engine` в source-модели (уточнить в ADR-024, не ломая sync-контракт) |
| ADR-021 | QR-pairing TV↔phone; device tokens; security-гейты CodeRabbit PR #5 | Не затрагивается | Без изменений |
| ADR-022 | Mobile: RN 0.8x bare, Hermes+NewArch; D6: платформенные возможности только за интерфейсами общих слоёв; D7: без динамической загрузки кода, deps bundled/pinned; D8: TV/desktop baseline | Rust Engine / embedded TorrServer — платформенные возможности → **только за интерфейсами** (TurboModule в `apps/mobile/src/platform/`, D6); bundled .so/.xcframework совместимы с D7 | ADR-024 фиксирует интеграционный путь (TurboModule), RN Фаза 2 остаётся предусловием |
| ADR-011 | pnpm workspace; JSON Schema contracts; core/contracts — чистый TS без Node/DOM API | Rust-код вне pnpm-пакетов (`core/rust/` без `package.json` — workspace его игнорирует, §2.4); контракты — Schema-first, переиспользуемые языками | Отдельный ADR «Rust stack» при возврате к резервной ветке (toolchain, CI, UniFFI/JNI) |

**Итог: прямых конфликтов с утверждёнными ADR нет.** Требуется: поправка ADR-015 (D2/D3) и новый
ADR-024; остальные ADR переиспользуются без изменений.

## 5. Библиотеки, лицензии и платформенные факты (web-верификация 2026-12-11)

### 5.1 TorrServer — основной движок

- **Лицензия GPL-3.0** (подтверждено GitHub API `repos/YouROK/TorrServer`, license.spdx_id =
  `GPL-3.0`, 2026-12-11). Go; 3.3k stars; репозиторий активен (push 2026-12-10).
- Актуальный релиз — **`MatriX.152` (2026-11-27)** (совпадает с research-доком репозитория).
  Артефакты релиза (GitHub API): Android-бинарники `TorrServer-android-{386,amd64,arm64,arm7}`
  (~62–67 MB — **голые исполняемые файлы, не AAR**), **`TorrServer-ios-TorrServerKit.xcframework.zip`**
  (~75 MB), darwin/linux/windows/freebsd, variants `gst-*`.
- **iOS-встраивание:** XCFramework существует upstream (static linking → derivative work,
  iOS 18+; research-док: риск App Store Guideline 5.2.3 для BitTorrent-клиентов).
- **Android-встраивание:** готового AAR upstream **нет**. Возможные пути: (a) собственная сборка
  через gomobile (research-док:90–92: «готовый kit только для iOS, Android-аналог нужно собирать
  отдельно»; саму возможность сборки не верифицировали);
  (b) упаковка исполняемого бинарника (ограничения W^X/запуска из data-каталога на Android 10+,
  политика Google Play). ADR-015 D2 уже предвидел для Android «engine spike» — он остаётся актуален.
- **GPL-гейт (ADR-015 D3/D4):** распространение (в т.ч. встраивание = derivative work при
  дистрибуции приложения) влечёт обязательства GPL-3.0 (source offer, текст лицензии, раскрытие
  изменений). Решение владельца D-A фиксирует направление, но **гейт не отменяет**: ADR-024 должен
  явно зафиксировать статус юридического заключения (получено / принято к риску решением владельца).

### 5.2 librqbit — резервный локальный движок (кандидат)

- **Версия 9.1.0** (опубликована 2026-10-29), **лицензия Apache-2.0** (crates.io API, все 29
  версий), edition 2024 (→ Rust toolchain ≥ ~1.85), ~15k строк Rust; 254k загрузок crates.io.
- Репозиторий: **`github.com/ikatson/rqbit`** (2.0k stars, 276 forks; push 2026-11-03; последний релиз
  crates.io — 9.1.0 от 2026-10-29). **Внимание:** ссылка `idanovich/librqbit` в предложении владельца — 404; корректный
  репозиторий — `ikatson/rqbit` (docs.rs-ссылка из предложения корректна).
- **Функции, покрытые README (проверено 2026-12-11), в сопоставлении с потребностью предложения:**
  - magnet URI + `.torrent` (`AddTorrent::from_url`, `torrent_from_bytes`) — TOR-001/002;
  - DHT собственной реализации (crate `dht`; BEP-5/32), PEX (BEP-11), uTP, IPv6, private torrents;
  - **sequential downloading — default and only option**; стриминг с приоритизацией pieces,
    блокировка stream до готовности pieces, seek через Range-заголовки — прямое попадание в
    требование §11 предложения («готовность начального участка»);
  - HTTP API: `GET /torrents/{id_or_infohash}/stream/{file_idx}` («Accepts Range header to seek»),
    `POST /torrents` (magnet/url/file), `update_only_files` (выбор файлов, BEP-53 в magnet),
    `pause`/`start`/`delete`/`forget` (с файлами или без), `/stats/v1`, playlist;
  - session resume: stateful server, fastresume (no rehashing), `SessionPersistenceConfig`;
  - rate limiting (upload/download), pause/unpause, active-задачи;
  - Basic auth HTTP API (`RQBIT_HTTP_BASIC_AUTH_USERPASS`), mDNS advertising, UPnP;
  - `Api` facade «works with simple serializable types» (используется desktop-приложением) —
    удобная основа для FFI-слоя (UniFFI/JNI) при возврате к резервной ветке.
- **Mobile-зрелость: не подтверждена.** В README/структуре репозитория — нет Android/iOS
  артефактов или биндингов; docs.rs собирается только для `x86_64-unknown-linux-gnu`. Это ровно
  открытый вопрос §14.1 предложения («не считать мобильную поддержку гарантированной до прототипа»).
- Технические заметки для будущего spike: TLS — feature `default-tls` (native-tls/OpenSSL) vs
  `rust-tls` (rustls); для Android-кросс-компиляции `rust-tls` устраняет OpenSSL-зависимость;
  sha1 — через `sha1w`: `sha1-ring` (в паре с `rust-tls`) или `sha1-crypto-hash` (в паре с
  `default-tls`).
- **Лицензионный вывод:** Apache-2.0 совместим с распространением OMP и **не влечёт GPL-обязательств**
  (в отличие от встраиваемого TorrServer) — сильный аргумент в пользу librqbit как резервного движка.

### 5.3 libtorrent — запасной вариант

- Единственный релевантный Rust crate на crates.io — `libtorrent` 0.1.1 (опубликован 2022-06-13,
  MIT, репозиторий `shawone/libtorrent-rs`): **2 версии за 4+ года, 1 строка Rust-кода в
  linecounts, документация отсутствует** — фактически заглушка. **Готовые Rust-биндинги
  libtorrent непригодны.**
- Реалистичный путь libtorrent — собственные биндинги (cxx/autocxx) к C++-библиотеке
  (BSD-3-Clause — по общедоступным данным, в рамках данного аудита не перепроверено).
  Это отдельный значительный объём работ; оправдан только если librqbit провалит spike (§14.1).
- **Вывод:** libtorrent не рассматривается как параллельная реализация (согласуется с рекомендацией
  предложения §14: «не следует заранее писать два движка»).

### 5.4 Сводка

| Движок | Роль | Лицензия | Готовность | Блокирующие гейты |
|---|---|---|---|---|
| TorrServer (network) | Основной, все платформы (как сегодня заложено в дизайне) | GPL-3.0 (внешний сервис, не распространяется) | API задокументирован, дизайн в репозитории (План 1, proposed) | Одобрение Плана 1; CodeRabbit-гейты PR #5 |
| TorrServer (embedded mobile) | Основной для mobile (решение D-A) | GPL-3.0 (derivative work при дистрибуции) | iOS: XCFramework есть; Android: AAR нет | **Legal opinion GPL (ADR-015 D3); App Store 5.2.3; Android-спайк (W^X/Play)** |
| librqbit | Резерв на будущее (решение D-B) | Apache-2.0 | Библиотека зрелая, функции покрыты; mobile не проверена | Spike mobile (FFI, DHT, background) — отложен |
| libtorrent | Не рассматривается | BSD-3-Clause (C++), Rust-crate — заглушка | — | Собственные биндинги = отдельный проект |

## 6. Ре-позиционирование 7 этапов предложения (§13) с учётом решений D-A/D-B

1. **Этап 1 — Архитектура и контракты (остаётся первым, уточнён):** единый `TorrentEngine`-контракт
   в `contracts/` (Schema-first, ADR-011 D2), модели (`TorrentInput`, `TorrentId`, `EngineId`,
   `EngineCapabilities`, `EngineHealth`, `TorrentInfo`, `TorrentFile`, `MediaStream`, опции),
   унифицированные статусы (§6 предложения), **ADR-024 + поправка ADR-015** (§7). Гейт: статус
   legal opinion GPL фиксируется в ADR-024.
2. **Этап 2 — TorrServer Adapter:** План 1 (proposed → требует одобрения владельца). Сетевой режим
   не меняется (TV/desktop/mobile-network). Mobile-embedded — отдельный трек (этап 5).
3. **Этапы 3–4 — Local Rust Engine + Engine Manager:** отложены решением D-B. На уровне контрактов
   (этап 1) Engine Manager проектируется сразу (иначе контракт придётся ломать), реализация
   rust-local — при возврате к резервной ветке после spike.
4. **Этап 5 — Mobile Integration:** embedded TorrServer через TurboModule (ADR-022 D6):
   iOS — XCFramework + Swift adapter (после legal opinion); Android — после spike (gomobile AAR
   или бинарник). Приём `.torrent` (File Provider) и `magnet:` (intent/URL scheme) — как в §8
   предложения. **Предусловие:** RN Фаза 2 (`apps/mobile` skeleton) — план есть, не исполнен.
5. **Этап 6 — Media Playback:** Media3 (Android) / AVPlayer (iOS) ↔ Player API. Research-док
   плеера есть: `15-Research/Media Player Candidates.md` (approved 2026-12-11 как направление;
   факты не верифицированы, чек-лист открыт); ADR «Player API + engine» требуется до реализации
   (Roadmap:61). Ссылка RN-аудита §9.4 («research не сделана») устарела относительно HEAD.
6. **Этап 7 — Тестирование:** критерии TOR-001..016 (предложение §12): TOR-001..004, 006..015
   покрываются этапами 1–2, 5–6; **TOR-005 (fallback на локальный движок) и TOR-016
   (cross-platform контракт Rust Engine) — резервная ветка (D-B)**, в текущий объём не входят.

## 7. Перечень проектов ADR (не утверждены; решения владельца)

1. **ADR-024 (проект): «Мобильная стратегия движка: встроенный TorrServer (форма C) + резервный
   локальный движок».** Содержание: решения D-A/D-B (2026-12-11); платформа-матрица (mobile —
   embedded TorrServer после гейтов + network; TV — network-only; desktop — без изменений
   (ADR-015 D2: network + managed sidecar B); локальный Rust Engine — резерв); целевой контракт
   `TorrentEngine` (contracts/, Schema-first); путь интеграции
   (TurboModule, ADR-022 D6); security-модель (§10 предложения = усиление ADR-015/018: loopback,
   токен локального stream, SSRF-валидация, лимиты задач/кэша/скорости, path-traversal-защита,
   секреты — только secure storage); **явная фиксация статуса legal opinion GPL**; границы
   sync/device-local для состояния задач (ADR-017); поле `engine` в source-модели (ADR-019,
   additive).
2. **Поправка ADR-015:** D2 (mobile: network + embedded после закрытия гейтов; Android —
   подтверждение результата engine-spike) и D3 (форма C: направление одобрено владельцем
   2026-12-11; дистрибуция — только после юридического заключения). Формулировки — после решения владельца
   о статусе legal opinion.
3. **Decision Log.md:** записи после утверждения ADR-024/поправки (проверка 4 architecture-checks).
4. **(Будущее, резервная ветка)** ADR «Rust Core Stack»: toolchain pin, структура `core/rust/`,
   CI-джоба (Rust toolchain сегодня в CI отсутствует), FFI-подход (UniFFI vs JNI/Swift), лицензия
   зависимостей (Apache-2.0 librqbit — зафиксировать).

## 8. Риски и открытые вопросы

1. **GPL legal opinion** — гейт дистрибуции embedded TorrServer (iOS XCFramework и Android-сборка).
   До заключения — только network-режим и internal builds без публичной дистрибуции.
2. **App Store Guideline 5.2.3** — риск отклонения iOS-приложения с торрент-функциональностью
   (research-док, 2026-12-08); решение по риску — за владельцем, фиксируется в ADR-024.
3. **Android-встраивание:** нет AAR upstream; W^X/ограничения запуска из data-каталога (Android
   10+), политика Google Play — инженерный spike обязателен до обещаний (ADR-015 D2).
4. **iOS background execution:** поведение TorrServerKit в фоне (приостановка процесса, сессии) —
   не проверено (вопрос §14.3 предложения); для embedded-режима обязателен spike.
5. **librqbit mobile (резерв):** spike отложен решением D-B; при возврате — проверить компиляцию
   под Android/iOS targets, FFI, DHT/NAT, восстановление сессий, последовательную загрузку (§14.1).
6. **Локальный HTTP stream + Media3/AVPlayer:** Range/seek на ещё не загруженном файле — spike
   (§14.2 предложения); у TorrServer поведение конкретной версии проверять интеграционными тестами
   (research-док: `/stream`, `/play` без Basic auth → trust-model предупреждение ADR-015).
7. **Предложение владельца не зафиксировано в репозитории:** документ «Архитектура гибридного
   торрент-движка» существует только в переписке; этот аудит — первая фиксация. Полное ТЗ
   (п. 6 §10 ниже) должно включать его как приложение или пересказать решения.
8. **RN Фаза 2 не исполнена** (`apps/mobile` нет) — предусловие любого mobile-интеграционного
   трка; план `2026-12-11-mobile-rn-phase2.md` готов (untracked).
9. **Rust CI:** отсутствие Rust toolchain в CI — инфраструктурное решение отложено вместе с D-B.
10. **Секреты TorrServer:** Basic creds/tokens — только Keychain/Keystore (`secretRef`), никогда
    в IndexedDB/SQLite-ботах/логах (ADR-015 Security, ADR-016 D4, ADR-023 D4) — наследуется
    без изменений.

## 9. Источники

### Репозиторий (worktree `omp-v.2-mobile` @ `23256a4`, проверено 2026-12-11)

- `docs/superpowers/plans/2026-12-08-torrserver-userdata-sync.md` (План 1; строки — см. §2.1, §3).
- `docs/knowledge/11-ADR/`: ADR-003, ADR-011, ADR-015, ADR-016, ADR-017, ADR-018, ADR-019,
  ADR-021, ADR-022, ADR-023 (цитаты по строкам в фактовом брифе research-субагента).
- `docs/knowledge/07-Integrations/`: `TorrServer Integration.md` (approved, API/ modes/ security),
  `TorrServer Local and Cloud.md`, `Integration Overview.md` (статус планов 1–6: proposed),
  `Player Integration.md` (proposed).
- `docs/knowledge/15-Research/TorrServer Integration.md` (2026-12-08: GPL-анализ, формы A/B/C,
  mDNS, XCFramework, App Store 5.2.3, факты по MatriX.152).
- `docs/knowledge/15-Research/Media Player Candidates.md` (approved 2026-12-11 как направление;
  факты не верифицированы; основание для ADR «Player API + engine», Roadmap:61).
- `tools/ci/architecture-checks.mjs`, `pnpm-workspace.yaml`, `.github/workflows/ci.yml`.
- `docs/knowledge/14-Roadmap/Roadmap.md` (строки 30–34, 59–62).
- `docs/architecture/react-native-migration-audit.md` (approved 2026-12-11; Фаза 5 — медиаплатформа).
- Фактовый бриф research-субагента: `hybrid-audit-facts-repo.md` (temp, 227 строк, path:line).

### Web (личная верификация, 2026-12-11)

- `https://crates.io/api/v1/crates/librqbit` — версия 9.1.0 (2026-10-29), license Apache-2.0,
  repository `github.com/ikatson/rqbit`, 29 версий, features (default-tls/rust-tls/http-api/...).
- `https://github.com/ikatson/rqbit` (README) — streaming support (sequential default, Range
  seek), HTTP API endpoints, Supported BEPs, features (fastresume, rate limiting, pause/resume/
  delete), code organization, desktop Tauri app; 2.0k stars, 276 forks, push 2026-11-03.
- `https://docs.rs/librqbit/latest/librqbit/` — API surface (Session, AddTorrent, Magnet,
  ManagedTorrent, SessionPersistenceConfig, Api facade, DhtSessionConfig); platform: только
  x86_64-unknown-linux-gnu.
- `https://crates.io/api/v1/crates/libtorrent` — 0.1.1 (2022-06-13), MIT, `shawone/libtorrent-rs`,
  1 строка кода, 2 версии — заглушка.
- `https://api.github.com/repos/YouROK/TorrServer` — license GPL-3.0 (spdx_id), Go, 3.3k stars,
  push 2026-12-10.
- `https://api.github.com/repos/YouROK/TorrServer/releases/latest` — MatriX.152 (2026-11-27):
  артефакты Android (386/amd64/arm64/arm7), `TorrServer-ios-TorrServerKit.xcframework.zip`,
  desktop/linux/freebsd, sha256-digests.

## 10. Следующие шаги (предлагаются; исполнение — по команде владельца)

1. Утверждение аудита владельцем — выполнено 2026-12-11 (status: `approved`).
2. Подготовить ADR-024 + поправку ADR-015 (§7) — требуется решение владельца о статусе legal
   opinion GPL (получено / риск принят / отложено). Владелец 2026-12-11: решение по лицензии
   отложено до готовности модулей программы.
3. Возобновить RN Фазу 2 (`apps/mobile` skeleton) — предусловие mobile-трека (план готов).
4. Одобрить и реализовать План 1 (TorrServer-адаптер, network-режим) — после закрытия
   CodeRabbit-гейтов PR #5 (Roadmap строка 34).
5. Spike Android-встраивания TorrServer (gomobile AAR vs бинарник; W^X/Play) — до публичных
   обещаний embedded-режима.
6. Полное ТЗ гибридного движка (этот аудит — фактическая основа; предложение владельца —
   приложение к ТЗ).