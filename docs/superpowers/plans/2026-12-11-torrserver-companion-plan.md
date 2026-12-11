---
type: plan
status: proposed
date: 2026-12-11
tags: [plan, torrserver, companion, android, mobile, updates, license]
---

# TorrServer companion + обновления внутри приложения — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Встроить TorrServer в мобильное приложение по companion-модели: OMP сам собирает Android companion-APK (TorrServer внутри через gomobile AAR, in-process, loopback-only) и публикует его в отдельном репозитории; приложение устанавливает и обновляет companion внутри себя — пользователь не заходит на GitHub. iOS — network-режим к LAN-экземплярам. Внутренний Rust-движок (D-B) — отдельный план после зелёного PR этого плана.

**Architecture:** Две подсистемы. (1) **Companion-репозиторий** — тонкое Android-приложение (Kotlin): Foreground Service + TorrServer через `gomobile bind` upstream-пакета `server/mobile/torrserverkit` (`StartServer`/`StopServer`/`IsRunning`; loopback-only bind — обязательное требование сборки, НЕ гарантия upstream: проверка порта в `StartServer` — только probe доступности, фактический bind через `settings.IPs`, по умолчанию все интерфейсы — проверено по MatriX.152); CI собирает AAR→APK под закреплённый upstream-тег и публикует релиз с `SHA256SUMS.txt`. (2) **OMP mobile** — сетевой адаптер (План 1: `TorrServerClient`, `DiscoveryService`) + in-app сценарий установки/обновления companion (GitHub Releases API → SHA-256 → системный установщик → reconnect через `/echo`). TV/desktop не меняются (ADR-015 D1/D2). В APK OMP GPL-кода нет — companion отдельное приложение; его публичная дистрибуция гейтится юрзаключением.

**Tech Stack:** Go 1.25+ (upstream server), gomobile (`golang.org/x/mobile`), Kotlin + Android Foreground Service, GitHub Actions + GitHub Releases (канал companion), RN 0.89 + TurboModules (сторона OMP, ADR-022 D6/D7), контракты Плана 1 (`TorrServerClient`, `DiscoveryService`, `LocalEngine`).

**Spec:** `docs/architecture/hybrid-torrent-engine-audit.md` (approved 2026-12-11), ADR-015 (approved), решения владельца 2026-12-11 (чат): модель (б) companion + in-app обновления; официального APK нет; companion — в отдельном репозитории; юрзаключение GPL отложено.

## Global Constraints

- **GPL-гейт:** companion-APK = derivative work TorrServer → **публичная дистрибуция только после юрзаключения GPL** (ADR-015 D3/D4). Internal builds и sideload на свои устройства допустимы (гибрид-аудит §8.1: «до заключения — только network-режим и internal builds без публичной дистрибуции»).
- **APK OMP чистый:** в приложении OMP нет кода/бинарников TorrServer (ADR-022 D7 — без динамической загрузки кода); companion — отдельный пакет, устанавливаемый системным установщиком.
- **Loopback-only:** companion слушает только `127.0.0.1` — обязательное требование к сборке; upstream НЕ гарантирует (проверка порта в `StartServer` — только probe доступности, фактический bind через `settings.IPs`, по умолчанию все интерфейсы — проверено по MatriX.152, 2026-12-11); верификация гейтом спайка: порт недоступен со второго устройства в той же Wi-Fi-сети. Порт 8090, при занятости 8091..8100 (ADR-015 D5; ADR-018 loopback-probe).
- **TV/desktop не трогаются:** TV — только network (ADR-015 D1); desktop — форма B (managed sidecar), вне объёма этого плана.
- **Секреты:** Basic-креды/токены — только secure storage платформы (ADR-015 Security, ADR-016 D4, ADR-023 D4); никогда в логах/конфигах/ботах хранилищ.
- **Trust-model:** `/stream` и `/play` без Basic auth — предупреждение показывается всегда при подключении к не-loopback экземпляру (ADR-015, гейт CodeRabbit PR #8 round 2, CWE-200).
- **Пины upstream:** companion собирается из закреплённого тега TorrServer (на дату плана — `MatriX.152`); обновление = новый пин + пересборка CI.
- **Без авто-установки и авто-подключения:** установка companion и подключение — только после явного действия пользователя (принцип ADR-018).
- UTF-8 без BOM, LF; `tools/ci/architecture-checks.mjs` зелёный (проверка 4: ADR-файл `status: proposed` без записи в Decision Log проверку не ломает — направление проверки Log(approved)→файл; запись добавляется при утверждении).
- Commit/push/merge — только с разрешения владельца; state-changing git/GitHub операции верифицировать через shell.
- **Rust-движок (D-B) — вне объёма** этого плана (отдельный план после зелёного PR; гибрид-аудит §6 этапы 3–4).

## Проверенные факты (2026-12-11)

1. **Официального APK/AAR TorrServer нет.** Просканированы 25 последних релизов — 0 ассетов `.apk`/`.aar`; `TorrServer-android-*` — ELF-исполняемые файлы (магия `7f 45 4c 46`; sha256 `TorrServer-android-arm64` = `168045641261c30c…` совпадает с GitHub UI). Мейнтейнер отказал в APK: issue #646 (2026-02): «это исполняемый файл, и никакими apk он не оформляется»; #219: «TorrServer is NOT Android app».
2. **Upstream имеет gomobile-пакет** `server/mobile/torrserverkit` (вложенный модуль, свой `go.mod`): `StartServer(port int, dataDir string) string` — `settings.Embedded=true`, `SearchWA=true` (через `settings.Args`), логи в `dataDir`. `net.Listen("tcp", "127.0.0.1:"+port)` внутри — только проверка доступности порта: слушатель сразу закрывается, фактический bind идёт через `settings.IPs` (в embedded-режиме не задаётся; `netbind.Normalize([])` → `":port"` — все интерфейсы; `server/web/server.go` + `server/netbind`; проверено по MatriX.152, 2026-12-11): loopback-only НЕ гарантирован upstream. `StopServer() string` (таймаут 5 с); `IsRunning() bool`. iOS XCFramework собран из него (`build-ios.sh`: `go run gen_web.go` из корня clone → swag → `gomobile bind -target=ios -iosversion=18.0 -tags=nosqlite`).
3. **Android AAR** — тот же bind с `-target=android/...` (тег `nosqlite`, CGO, Android NDK) — требует спайка (Фаза 1); готового Android-кита upstream нет.
4. **iOS:** XCFramework статический → derivative work, iOS 18+, риск App Store Guideline 5.2.3 (гибрид-аудит §5.1) — форма C отложена.
5. **RN Фаза 2 не исполнена** (`apps/mobile` нет) — предусловие Фазы 4 (план `2026-12-11-mobile-rn-phase2.md` готов, не исполнен).

## Решения владельца (2026-12-11, чат)

1. **Модель (б): companion + in-app скачивание** — пользователь не заходит на GitHub; обновления внутри приложения.
2. **OMP собирает companion сам** (официального APK не существует — факт 1).
3. **Канал: отдельный репозиторий companion** (выбор владельца).
4. **Юрзаключение GPL отложено** (владелец, гибрид-аудит §10.2) — гейт публичной дистрибуции.
5. **Rust-движок — отдельный план после зелёного PR** этого плана.

## Фазы и гейты

| Фаза | Содержание | Гейт / зависимость |
|---|---|---|
| 0 | ADR-024 (proposed) + поправка ADR-015 | одобрение владельца |
| 1 | Android-спайк: AAR + FGS на S21 | критерии выхода Фазы 1 |
| 2 | Companion-репозиторий + CI + первый internal build | Фаза 1; юрзаключение — для публичного релиза |
| 3 | OMP: сетевой адаптер (План 1) | одобрение Плана 1; гейт CodeRabbit PR #5 |
| 4 | OMP mobile: in-app установка/обновление companion | RN Фаза 2; Фаза 2 |
| 5 | iOS: network-режим (LAN-экземпляры) | Фаза 3 |
| → | Rust-движок (D-B) — отдельный план | PR зелёный; ADR «Rust Core Stack» |

Фазы 0–2 не зависят от RN Фазы 2 и могут идти параллельно с мобильным треком; Фаза 4 от неё зависит жёстко.

---

### Фаза 0: ADR (документы, proposed)

**Files:**
- Create: `docs/knowledge/11-ADR/ADR-024 Mobile Engine Strategy.md` (`status: proposed`)
- Modify: `docs/knowledge/11-ADR/ADR-015 TorrServer Integration Mode.md` (раздел «Поправка (proposed)»; статус файла не меняется)
- Modify: `docs/knowledge/11-ADR/Decision Log.md` — **только после утверждения** владельцем (иначе проверка 4 architecture-checks не затрагивается: proposed-файл без записи допустим)

**ADR-024 — содержание (проект из гибрид-аудита §7.1 + companion-модель):**
- [ ] Решение: Android — companion-приложение (OMP собирает из upstream-исходников; отдельный репозиторий; in-app установка/обновление); iOS — network-only до формы C; TV/desktop — без изменений.
- [ ] Платформа-матрица (mobile/TV/desktop) и жизненный цикл companion (FGS, loopback-bind, порт 8090/8091..8100, dataDir в app-private, лимит кэша и очистка — ADR-015 D5).
- [ ] Дистрибуция: публичный релиз — только после юрзаключения GPL; internal builds — допустимы; статус заключения фиксируется явно (получено / риск принят / отложен).
- [ ] Security: loopback-bind — обязательное требование (не гарантия upstream) + гейт спайка (порт недоступен из LAN); граница аутентификации вызывающей стороны (CWE-306); trust-model предупреждение (не-loopback); секреты — только secure storage; `SearchWA=true` в `StartServer` — пометка (loopback-only); лимиты кэша/задач.
- [ ] Границы sync/device-local для состояния задач (ADR-017); поле `engine` в source-модели (ADR-019, additive).
- [ ] Открытый вопрос: mDNS-анонс companion в LAN (телефон как сервер для TV/iOS) vs loopback-only.

**Поправка ADR-015 (проект из гибрид-аудита §7.2):**
- [ ] D2 (Android Phone): companion-модель как on-device форма (вместо «форма A только при наличии engine» — engine существует как сборка OMP); результат спайка Фазы 1 — предусловие.
- [ ] D3/D4 (дистрибуция): companion-APK распространяется проектом OMP → юрзаключение — гейт публичного релиза; в APK OMP GPL-кода нет (arms-length: отдельное приложение + localhost HTTP).

**Проверка:** `node tools/ci/architecture-checks.mjs` — все 4 проверки зелёные.

---

### Фаза 1: Android-спайк (S21)

**Цель:** подтвердить техническую осуществимость companion до вложений в репозиторий и CI (гейт ADR-015 D2 «engine spike»).

**Протокол:**
- [ ] Шаг 1: окружение — Go 1.25+, Android NDK, `gomobile init` (JDK 21 + Android SDK + S21 `R5CR102C5AA` уже есть из RN Фаза 2 Task 0).
- [ ] Шаг 2: `git clone --depth 1 --branch MatriX.152 https://github.com/YouROK/TorrServer.git`; из корня clone (НЕ из `server/` — `gen_web.go` лежит в корне и использует root-relative пути `web/`, `server/web/pages/`; проверено по MatriX.152; CodeRabbit PR #20): `go run gen_web.go` (встраивание web — как в `build-ios.sh`; требует Node + yarn для сборки `web/build`).
- [ ] Шаг 3: `cd server/mobile/torrserverkit && go mod tidy && gomobile bind -target=android/arm64 -tags=nosqlite -o torrserverkit.aar .` (зеркало `build-ios.sh`; версия — через ldflags `-X server/version.Version=…`).
- [ ] Шаг 4: тонкое Kotlin-приложение: `TorrServerService` (Foreground Service; Android 14+: `foregroundServiceType` + уведомление + `POST_NOTIFICATIONS`) вызывает `StartServer(8090, filesDir)` из сгенерированного AAR (точное имя класса/пакета — по результату `gomobile bind`; iOS-аналог API: `TorrserverkitStartServer/StopServer/IsRunning`); `MainActivity` — статус, старт/стоп.
- [ ] Шаг 5: установка на S21; проверки: `GET http://127.0.0.1:8090/echo` отвечает; фактический слушатель — только loopback (`adb shell netstat`/`ss`: bind `127.0.0.1`); **обязательный гейт (CodeRabbit PR #20):** со второго устройства в той же Wi-Fi-сети порты 8090..8100 недоступны — до прохождения проверки спайк не принимается; прототип границы аутентификации вызывающей стороны (per-install secret через IPC или эквивалент — ADR-024 Security); данные в app-private каталоге; экран выключен 30 мин — сервис жив; убийство процесса — перезапуск (`START_STICKY` or on-demand); `StopServer` — чистая остановка; порт 8090 занят → fallback-порт работает.
- [ ] Шаг 6: зафиксировать в отчёте: размер APK; расход батареи/сети (30 мин воспроизведения); поведение FGS-уведомления на Android 14; семантику тега `nosqlite` (хранилище в embedded-режиме); минимальный API level.

**Критерии выхода:** AAR собирается из закреплённого тега; `/echo` отвечает на loopback; порт недоступен со второго устройства в той же Wi-Fi-сети (обязательный гейт); граница аутентификации вызывающей стороны определена/прототипирована; FGS живёт 30 мин в фоне; W^X-проблем нет (in-process — бинарник не исполняется).
**При провале:** стоп, отчёт владельцу, пересмотр модели (а/в) — вложения в репозиторий не делать.

---

### Фаза 2: Companion-репозиторий

**Решения владельца до старта:** имя репозитория (предложение: `omp-torrserver-companion`); package id (предложение: `org.omp.torrserver`); лицензия (предложение: GPL-3.0-совместимая — derivative work; финал после юрзаключения); момент решения по release-подписи (keystore).

**Files (новый репозиторий):**
- `app/` — Kotlin: `TorrServerService.kt` (FGS-жизненный цикл: старт/стоп/рестарт с backoff, ADR-015 D5), `MainActivity.kt` (статус, версия, start/stop), `res/` (уведомление, иконки).
- `build/torrserverkit/` — пин upstream-тега + скрипт сборки (зеркало `build-ios.sh` для android-цели: `gen_web.go` → swag (опц.) → `gomobile bind -target=android/arm64,armeabi-v7a,x86_64`).
- `.github/workflows/release.yml` — по тегу: Go + NDK → AAR → APK (подпись) → GitHub release + `SHA256SUMS.txt` (как у upstream Silo-релизов).
- `LICENSE`, `README.md` — лицензия, воспроизводимость сборки, пин upstream, ссылка на OMP.

**Политика обновления upstream:** новый релиз TorrServer → пин нового тега → пересборка. Триггер — ручной, с одобрения владельца (авто — позже, отдельным решением).

**Гейт:** публичный релиз — только после юрзаключения (G2). До него — internal builds (sideload на свои устройства, тест на S21).

---

### Фаза 3: OMP — сетевой адаптер (План 1)

План 1 (`docs/superpowers/plans/2026-12-08-torrserver-userdata-sync.md`, proposed) определяет контракты: `TorrServerClient` (`ping`/`getSettings`/`listTorrents`/`getTorrent`/`addTorrent`/`removeTorrent`/`dropTorrent`/`getStat`/`buildStreamUrl(hash, fileIndex)`/`getViewed`/`setViewed`/`getSubtitles`), `DiscoveryProvider`/`DiscoveryService` (loopback-probe 8090..8100 + mDNS `_torrserver._tcp` + manual), `LocalEngine`, `UserDataStore`, модульная раскладка `modules/torrserver`.

**Существенное уточнение для companion:** OMP **не управляет** жизненным циклом companion (отдельное приложение со своим FGS). OMP — чистый клиент к `127.0.0.1`: probe → `/echo` → `TorrServerClient`. `LocalEngine` (start/stop/pickPort/ensureHealthy) применяется только к desktop form B — вне объёма этого плана.

**Онбординг (ADR-015 форма A):** probe не нашёл экземпляр → «companion не установлен» → сценарий установки (Фаза 4) или ручная ссылка/инструкция; проверка `/echo`; trust-model предупреждение (в т.ч. для loopback — правило формы A: OMP не гарантирует bind принятого процесса, CodeRabbit PR #8 round 2).

**Гейты:** одобрение Плана 1 владельцем; CodeRabbit-гейты PR #5 (Roadmap:34).

---

### Фаза 4: in-app установка/обновление companion (OMP mobile)

**Предусловие:** RN Фаза 2 (`apps/mobile` skeleton) — план `2026-12-11-mobile-rn-phase2.md`, не исполнен. Детальная разбивка задач — после Фазы 2 и Плана 1 (интерфейсы TurboModule уточняются по факту skeleton).

**Сценарии:**
- [ ] **Проверка обновлений:** версия установленного companion читается из пакета (`PackageManager.getPackageInfo` → `versionName`; требует `<queries>` для package companion в манифесте) и сравнивается с последним релизом companion-репозитория (`GET /releases/latest`). `/echo` возвращает версию TorrServer (`version.Version` — закреплённый тег), а не версию APK companion, и для сравнения обновлений не годится (CodeRabbit PR #20). Уведомление пользователю при новой версии.
- [ ] **Скачивание:** APK в кэш приложения; только HTTPS; прогресс; обязательная проверка SHA-256 по `SHA256SUMS.txt` релиза.
- [ ] **Установка:** `ACTION_VIEW` intent + `FileProvider` (или `PackageInstaller`) → системный диалог; подтверждение пользователя (требование Android; `REQUEST_INSTALL_PACKAGES` — опциональная зона риска Play review — открытый вопрос).
- [ ] **Reconnect:** FGS companion запущен (после launch-шага — см. «Первый запуск») → OMP: probe → `/echo` → статус «обновлено».
- [ ] **Первый запуск:** probe не нашёл companion → онбординг «установить companion» → тот же download+install → **user-visible launch-шаг**: установка APK не запускает FGS (новый пакет не получает `ACTION_PACKAGE_ADDED`; сервис требует явного старта — CodeRabbit PR #20): пользователь открывает companion (или OMP запускает его exported `MainActivity` через explicit intent), сервис стартует → `/echo`-проверка → trust-предупреждение.

**Security:** SHA-256 обязателен; HTTPS only; без тихой установки (только подтверждение пользователя). Downgrade: Android отклоняет установку APK с меньшим `versionCode` поверх установленного пакета (`INSTALL_FAILED_VERSION_DOWNGRADE`) — обычным установщиком downgrade невыполним (CodeRabbit PR #20); поддерживаемый путь: сначала удалить companion (последствие для данных: кэш и состояние сессий теряются), затем установить старый APK с проверкой SHA-256 и явным подтверждением пользователя; в CI `versionCode` строго возрастает.

**Реализация (RN):** платформенная возможность — за интерфейсом (ADR-022 D6); TurboModule или чистый TS + intent через bridge — по результату Фазы 2; без динамической загрузки кода (D7).

**Открытый вопрос (ADR-024):** если OMP будет в Google Play — sideload-сценарий через intent может вызвать вопросы Play review; канал дистрибуции OMP (Play vs вне Play) — решение владельца.

---

### Фаза 5: iOS — network-режим

- OMP iOS подключается к TorrServer-экземплярам в LAN: desktop/NAS TorrServer (probe/manual, mDNS `_torrserver._tcp`, ADR-018 discovery). Android companion — loopback-only (ADR-024 решение #6) и не является LAN-сервером для iOS в v1; раздача с телефона в LAN — открытый проектный вопрос (ниже).
- Companion на iOS в v1 нет: форма C (XCFramework in-process) — derivative work, iOS 18+, App Store 5.2.3; только после юрзаключения и отдельного ADR.
- Открытый вопрос (ADR-024): анонсирует ли companion mDNS в LAN (телефон как сервер для TV/iOS) — loopback исключён из анонса upstream (факт Плана 1); поведение Embedded-режима проверить в Фазе 1/2.

---

### Follow-on: Rust-движок (D-B) — отдельный план

После зелёного PR этого плана (порядок владельца 2026-12-11):
1. ADR «Rust Core Stack» (proposed): пин toolchain, структура `core/rust/`, CI-джоба (Rust в CI отсутствует), FFI-подход (UniFFI vs JNI) — гибрид-аудит §7.4.
2. Контракт `TorrentEngine` (contracts/, Schema-first, ADR-011 D2) + Engine Manager — гибрид-аудит §6 этап 1 (проектируется на уровне контрактов сразу, чтобы появление движка не ломало адаптеры).
3. Спайк librqbit 9.1.0 (Apache-2.0): mobile-таргеты, FFI, DHT/NAT, background, session resume — гибрид-аудит §5.2, §8.5.
4. Адаптер движка за контрактом; TOR-005 (fallback) и TOR-016 (cross-platform контракт) — гибрид-аудит §6 этап 7.

## Review Focus

- **GPL-дистрибуция** — companion-APK есть derivative work: публичный релиз только после юрзаключения (гейт G2); до этого internal builds. Пинится Фазой 0 (ADR-024) и гейтом Фазы 2.
- **Android 14+ FGS** — foreground service type, уведомление, `POST_NOTIFICATIONS`: без них сервис убивается в фоне. Пинится Фазой 1 шаг 5 (30 мин фон).
- **Конфликт портов** — 8090 занят другим экземпляром → companion не должен занимать порт (`StartServer` возвращает «port in use»): probe 8090..8100 (ADR-015 D5). Пинится Фазой 1 шаг 5 и Фазой 3 (probe).
- **Trust-model** — `/stream`, `/play` без auth: предупреждение для не-loopback; loopback-bind companion — обязательное требование, верифицируемое гейтом спайка (upstream НЕ гарантирует — CodeRabbit PR #20), но онбординг `/echo`-проверка и предупреждение — всегда (правило формы A). Пинится Фазой 3 (онбординг).
- **Аутентификация вызывающей стороны** — любой app на устройстве обращается к loopback-порту companion (CWE-306): API требует аутентификации вызывающего (per-install secret через signature-защищённый IPC или эквивалент); loopback-bind сам по себе не аутентификация. Пинится ADR-024 Security и гейтом Фазы 1.
- **Целостность обновлений** — SHA-256 обязателен, HTTPS only, подтверждение пользователя; без тихой установки. Пинится Фазой 4.
- **Дрейф upstream** — пины тегов; новый релиз TorrServer → пересборка companion; изменения API могут сломать клиент Плана 1 — интеграционные тесты на закреплённой версии (гибрид-аудит §8.6). Пинится Фазой 2 (политика обновления) и Фазой 3 (тесты адаптера).
- **Чистота APK OMP** — GPL-кода в APK OMP нет (ADR-022 D7); companion — отдельный пакет через системный установщик, не bundled. Пинится Фазой 4.
- **`SearchWA=true`** — `StartServer` включает поиск без аутентификации: допустимо только loopback; пометка в security-ревю. Пинится Фазой 0 (ADR-024) и Фазой 1 (проверка bind).

## Открытые вопросы (решения владельца)

1. **Объём PR:** только этот план, или план + черновики ADR-024 и поправки ADR-015 (status: proposed)?
2. **Companion-репозиторий:** имя (`omp-torrserver-companion`?) и package id (`org.omp.torrserver`?).
3. **Лицензия companion-репозитория:** GPL-3.0 (предложение; финал — после юрзаключения)?
4. **mDNS в LAN:** должен ли companion анонсироваться в сеть (телефон как сервер для TV/iOS) или только loopback?
5. **Google Play:** планируется ли OMP в Play (sideload через intent — риск review) или дистрибуция вне Play?
6. **Подпись релизов:** когда решать вопрос release-keystore (до первого публичного билда)?

## Вне объёма

- Rust-движок (отдельный план), desktop form B (managed sidecar), изменения TV, OMP Cloud (ADR-004), плеер/Media3 (гибрид-аудит этап 6 — отдельный ADR), iOS-форма C (XCFramework in-process).