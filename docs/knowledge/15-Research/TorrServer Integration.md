---
type: research
status: research
date: 2026-12-08
owner:
tags: [research, torrserver, integration, license]
---

# TorrServer Integration

## Question

Как встроить TorrServer в OMP v.2: режимы «на устройстве» и «в сети», обнаружение
экземпляров (включая TV), QR-пейринг TV с телефоном/десктопом и синхронизацию
пользовательских данных - и какие лицензионные (GPL-3.0) и платформенные
ограничения определяют эти решения.

## Context

Roadmap Phase 3 требует воспроизведения потоков через TorrServer; TV-платформы
(Tizen 4+, webOS 4+, Android TV) не могут хостить серверный процесс; пользовательские
данные (профили, прогресс, история, watchlist, библиотека торрентов) должны жить на
устройстве и синхронизироваться между устройствами аккаунта. Ключевое внешнее
ограничение - лицензия TorrServer GPL-3.0. Связанный план:
`docs/superpowers/plans/2026-12-08-torrserver-userdata-sync.md` (до создания спецификаций
в Task 0.8 плана этот план является спецификацией).

## Method

Анализ исходников upstream TorrServer (релиз `MatriX.152` от 2026-11-27,
`YouROK/TorrServer`): `server/docs/swagger.json`, `server/bonjour/bonjour.go`,
`server/mobile/torrserverkit/torrserverkit.go`; платформенные API-доки
(Android `NsdManager`, Tizen DNSSD, webOS Luna/SSDP, iOS `NWBrowser`);
лицензионный анализ GPL-3.0 и App Store Guideline 5.2.3. Факты отделены от
предположений (разделы Verified Facts / Assumptions).

## Findings

### 1. Лицензионный анализ (GPL, распространение)

- TorrServer распространяется под **GPL-3.0**. Любое распространение бинарника
  (sidecar, в комплекте с OMP, через OMP Cloud) - это conveyance: обязанность
  предоставить исходный код (или письменное предложение), текст лицензии и
  раскрытие изменений для модифицированных сборок.
- **iOS**: запуск сервера как subprocess невозможен; только in-process через
  `TorrServerKit.xcframework`; минимальная iOS 18.0; статическая линковка делает
  приложение derivative work GPL-3.0; риск отклонения по App Store Guideline
  5.2.3 (клиенты BitTorrent).
- **Android**: запуск внешнего бинарника из data-каталога ограничен современными
  версиями Android; официального APK нет; готовой embeddable-библиотеки (AAR) в
  upstream нет - только самостоятельная сборка бинарника (gomobile/форк).
- **Tizen/webOS**: запуск локального серверного процесса невозможен в принципе.
- **OMP Cloud**: распространение модифицированного TorrServer добавляет к GPL-
  обязанностям вопросы ответственности за распространяемый контент - отдельная
  юридическая проработка, не в v1.

### 2. Режимы on-device (desktop/mobile, не TV)

- **A. Установлен пользователем**: OMP подключается к `127.0.0.1:8090`, бинарник
  не распространяет - минимальный GPL-риск; нужен онбординг и проверка `/echo`.
- **B. Managed install**: OMP скачивает официальный релиз, проверяет SHA-256,
  запускает sidecar, обновляет по закреплённой версии; юридически - выяснить,
  является ли это conveyance; источник только официальный GitHub/ghcr.
- **C. Встроенная библиотека**: iOS XCFramework (iOS 18+, derivative work GPL,
  риск 5.2.3); Android - нужен spike и юррешение. Только после отдельного ADR
  и юридического заключения.

### 3. API и модель доверия

- Swagger 2.0 в `/swagger/index.html`, basePath `/`. Ключевые пути: `GET /echo`,
  `POST /settings` (get/set/def), `POST /torrents` (add/get/set/rem/list/drop/wipe),
  `POST /torrent/upload`, `GET /stat`, `GET /stream` (link/index/play/m3u/stat/save/
  title/poster/category), `GET /play/{hash}/{id}`, `POST /viewed` (set/rem/list),
  `GET /subs/{hash}/{id}`, `GET /playlist`, `GET /gst/{hash}/master.m3u8`,
  `POST /cache`, `GET /storage/settings`, `POST /ssl/*`.
- **Важно для доверия в LAN**: `/stream` и `/play/{hash}/{id}` объявлены без
  Basic auth; `/torrents` и `/viewed` - с Basic. Любое устройство в сети LAN
  может открывать поток чужого экземпляра без пароля.
- HTTP Basic auth опционален (`--httpauth`, `accs.db`); TLS опционален, по
  умолчанию self-signed. Порт по умолчанию 8090.
- TorrServer хранит собственный timecode (`/viewed`), но это состояние конкретного
  сервера; источником истины для resume остаётся OMP.

### 4. mDNS и embedded-kit

- Сервис `_torrserver._tcp` (плюс `_http._tcp`/`_https._tcp` при TLS); TXT-поля:
  `version=`, `path=/`, `https=<port>`; включается настройкой `EnableBonjour`.
- Loopback-интерфейсы исключаются из анонса - встроенный loopback-экземпляр по
  mDNS не виден (нужен loopback-проб `127.0.0.1:8090..8100`).
- Embedded-режим (gomobile kit): `StartServer(port, dataDir)` слушает только
  `127.0.0.1`, ставит `settings.Embedded=true`; готовый kit только для iOS,
  Android-аналог нужно собирать отдельно.

### 5. LAN-discovery на TV

- **Android TV**: `NsdManager` доступен нативному Android-слою, не webview-JS;
  нужен нативный bridge-модуль (`MulticastLock` для multicast).
- **Tizen 4+**: native DNSSD API доступен нативному/service-приложению; web-рантайм
  Tizen API mDNS не имеет - только нативный мост или fallback.
- **webOS 4+**: Luna-сервис/SSDP, если сервис доступен на прошивке; web-рантайм
  mDNS не имеет - тот же вывод.
- Вывод: на Tizen/webOS обнаружение возможно только через нативный мост,
  QR-пейринг, список источников из аккаунта или ручной URL; прямой mDNS из
  браузерного контекста недоступен.

### 6. QR-пейринг TV ↔ телефон/десктоп

- Выбранный вариант - backend-mediated device code (device-code flow): TV
  показывает QR с одноразовым `pairingId`; телефон/десктоп (авторизованный)
  подтверждает; backend привязывает устройство к аккаунту и выдаёт revocable
  device token; TV получает его polling'ом. Работает через интернет, телефон и
  TV не обязаны быть в одной сети.
- Камеры на TV: практически отсутствуют на Tizen/webOS и редки на Android TV -
  поэтому TV не сканирует, а ПОКАЗЫВАЕТ QR; сканирует телефон/десктоп. Ручной
  6–8-значный код - fallback без камеры.
- Прямой LAN-пейринг (эфемерный HTTP/WS на TV) - сложнее (TLS/CORS/NAT/discovery);
  только fallback для локального сценария.
- Безопасность: TTL 2–5 минут, одноразовый `pairingId`, rate limit на start/approve,
  блокировка после N неудач; в QR нет пароля/сессии/URL с credentials; `sourceUrl`
  передаётся только после подтверждения на телефоне и проходит SSRF-валидацию;
  device token отдельный и revocable. Дополнительно (гейты CodeRabbit, PR #5):
  poll-ответ должен быть привязан к TV-only секрету (CWE-287), credentials/tokens
  только по TLS (CWE-319), включая политику пересылки credentials на редиректах.

## Verified Facts

Проверено 2026-12-08 по источникам из раздела Sources:

- Лицензия TorrServer - GPL-3.0; последний релиз на дату исследования -
  `MatriX.152` (2026-11-27), Go, репозиторий `YouROK/TorrServer`.
- Бинарники: Windows amd64/386; macOS amd64/arm64; Linux (amd64/arm64/arm7/arm5/
  386/mips/riscv64); FreeBSD; Android (arm64/arm7/amd64/386); Docker
  `ghcr.io/yourok/torrserver`; iOS - `TorrServer-ios-TorrServerKit.xcframework.zip`.
- Embedded-kit: `StartServer(port, dataDir)` только loopback; `settings.Embedded=true`;
  готовый kit только iOS.
- mDNS-сервис `_torrserver._tcp`; TXT: `version=`, `path=/`, `https=<port>`;
  `EnableBonjour`; loopback из анонса исключается.
- Swagger 2.0, basePath `/`; `/stream` и `/play/{hash}/{id}` без Basic auth;
  `/torrents`, `/viewed` с Basic; TLS опционален (self-signed по умолчанию);
  Basic опционален (`--httpauth`, `accs.db`); порт 8090.
- `/viewed` хранит timecode на стороне сервера; resume-источник истины - OMP.

## Assumptions

- Десять допущений владельца плана (режимы, mDNS, IndexedDB, LWW, синхронизируемые
  данные, профили/семейный экран, infohash-слияние, PIN-хеш, QR-пейринг) приняты
  владельцем как есть 2026-12-08 и не пересматриваются здесь.
- Камеры нет на подавляющем большинстве Tizen/webOS/Android TV Fleet - допущение
  о парке устройств, не факт API.
- webOS Luna/SSDP mDNS-сервис доступен не на всех прошивках - требует проверки
  на целевых firmware (risks).
- Tizen native DNSSD доступен только нативному/service-приложению - по документации
  платформы, требует spike на устройстве.

## Options

- Режимы on-device: A (user-installed) / B (managed install) / C (embedded) / D (cloud-proxy) -
  сравнение обязанностей GPL в разделе Findings 1-2; решение фиксируется ADR-015.
- Обнаружение: mDNS + loopback + ручной URL; TV - native bridge / QR / cloud-список /
  ручной URL; опциональный subnet probe только desktop/mobile и Android TV - ADR-018.
- Пейринг: A (backend device code, выбран) / B (прямой LAN) / C (QR только с URL) /
  D (ручной код) - ADR-021.
- Локальная БД: IndexedDB v1 / SQLite-мосты / гибрид - ADR-016.
- Синхронизация: server-authoritative LWW+outbox+cursor (выбрано) / event log / CRDT / P2P - ADR-017.

## Recommendation

v1: сетевой режим на всех платформах; on-device - B (managed sidecar) на
Windows/macOS; A на Android Phone только при наличии engine; iOS - только
сетевой режим; до юридического заключения по GPL; C - только после
отдельного ADR и юрзаключения; TV - только сетевой экземпляр. Обнаружение -
mDNS `_torrserver._tcp` + loopback-проб + ручной URL; TV - нативный мост/QR/cloud.
Пейринг - backend device-code flow с гейтами безопасности из Findings 6.
Данные - IndexedDB + server-authoritative LWW sync. Соответствует решениям
ADR-015..021 (задачи 0.2-0.7, 0.9).

## Risks / Unknowns

- Юридическое заключение по GPL не получено: блокирует C и ставит под вопрос
  conveyance у B; до заключения OMP не распространяет бинарник.
- App Store Guideline 5.2.3: риск отклонения iOS-приложения с embedded TorrServer.
- Фрагментация Tizen/webOS: доступность native mDNS/SSDP bridge на целевых
  прошивках не проверена (spike в Phase 3).
- `/stream` без auth в LAN: модель доверия и предупреждения пользователя - ADR-015
  (security); не отправлять креды найденным экземплярам автоматически.
- Семантика `retained_seq`/purge и защита от stale-push в плане TorrServer уже
  имеет findings CodeRabbit (PR #5) - фиксы в исходном плане до Phase 3
  (см. заметки Roadmap Phase 3 и security-гейты CodeRabbit PR #5).

## Sources

- `YouROK/TorrServer`, release `MatriX.152` (2026-11-27), accessed 2026-12-08:
  - `server/docs/swagger.json` (пути API, Basic auth, basePath);
  - `server/bonjour/bonjour.go` (сервис `_torrserver._tcp`, TXT-поля, исключение loopback);
  - `server/mobile/torrserverkit/torrserverkit.go` (`StartServer`, embedded, loopback-only).
- LICENSE TorrServer (GPL-3.0), accessed 2026-12-08.
- Apple App Store Review Guidelines 5.2.3, accessed 2026-12-08.
- Android `NsdManager` documentation; Tizen DNSSD API documentation;
  webOS Luna service / SSDP documentation, accessed 2026-12-08.
- `docs/superpowers/plans/2026-12-08-torrserver-userdata-sync.md`, раздел
  «Установленные факты по TorrServer (2026-12-08)».

## Next Steps

- ADR-015..021 (Tasks 0.2-0.7, 0.9) фиксируют решения по этому исследованию.
- Task 0.8 создаёт спецификации (`07-Integrations/TorrServer Integration.md`,
  `06-Backend/User Data and Sync.md`) и обновляет каталоги/индексы.
- Юридическое заключение по GPL - gate для режимов B/C; заказывается до Phase 3.