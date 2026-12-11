---
type: adr
id: ADR-024
status: proposed
date: 2026-12-11
decision_owner: spacesarmat (repository owner)
tags: [adr, torrserver, mobile, companion, engine, license]
---

# ADR-024: Mobile Engine Strategy — TorrServer companion (Android) + network-режим (iOS) + Rust-движок как резерв

## Status

Proposed. Черновик подготовлен 2026-12-11 по решениям владельца (чат, 2026-12-11):
модель (б) «companion + обновления внутри приложения», companion — в отдельном
репозитории, юрзаключение GPL отложено. Основание:
`docs/architecture/hybrid-torrent-engine-audit.md` (approved 2026-12-11), §1 и §7.1.
Запись в Decision Log — только после утверждения владельцем (до этого файл не
затрагивает проверку 4 architecture-checks).

## Context

ADR-015 зафиксировал режимы интеграции TorrServer; форма C (встроенная библиотека)
отложена до юрзаключения GPL-3.0 и отдельного ADR (ADR-015 D3). Гибрид-аудит
(approved 2026-12-11) задал направление D-A (встраивание TorrServer в мобильные
приложения) и резерв D-B (локальный Rust Engine, кандидат librqbit).

Резис-рекон 2026-12-11 (гибрид-аудит §5, проверенные факты плана companion):

- Официального APK/AAR TorrServer не существует: 25 последних релизов
  просканированы — 0 ассетов `.apk`/`.aar`; Android-ассеты — ELF-исполняемые файлы
  (для Termux). Мейнтейнер отказал в APK: issues #646 (2026-02), #219 (2023).
- У upstream есть gomobile-пакет `server/mobile/torrserverkit`
  (`StartServer`/`StopServer`/`IsRunning`). `127.0.0.1`-bind внутри `StartServer` —
  только проверка доступности порта (слушатель сразу закрывается): фактический
  слушатель биндится через `settings.IPs` — в embedded-режиме не задаётся, по
  умолчанию все интерфейсы (`server/web/server.go`, `server/netbind`; проверено по
  исходникам MatriX.152, 2026-12-11). Loopback-only НЕ гарантирован upstream — это
  обязательное требование к сборке companion (решение #6). iOS XCFramework собран
  из этого пакета (`build-ios.sh`).
- Поэтому чистая форма A («пользователь устанавливает официальный релиз») на Android
  нереализуема — устанавливать нечего; чистая форма C (библиотека внутри APK OMP)
  загрязняет APK OMP GPL-кодом (ADR-022 D7) и на iOS добавляет риск App Store 5.2.3.

## Decision Drivers

- Пользователь не заходит на GitHub: установка и обновления companion — внутри OMP.
- APK OMP остаётся чистым от GPL-кода (ADR-022 D7; минимизация conveyance-обязательств
  до юрзаключения).
- Техническая осуществимость на Android (gomobile AAR, Foreground Service, W^X)
  подтверждается спайком до вложений в репозиторий и CI.
- Публичная дистрибуция derivative work гейтится юрзаключением GPL.

## Considered Options

- **A. Форма A в чистом виде** (user-installed из официального релиза) — нереализуема:
  официального APK/AAR нет (факты выше).
- **B. Форма C в чистом виде** (TorrServer внутри APK OMP) — GPL-загрязнение APK OMP,
  App Store 5.2.3 на iOS; отклонено для v1.
- **C. Companion-модель**: OMP сам собирает отдельное Android-приложение из
  upstream-исходников (gomobile bind → AAR → Foreground Service, in-process,
  loopback-only), публикует в отдельном репозитории; OMP — чистый сетевой клиент к
  `127.0.0.1`; установка/обновление внутри OMP. Принято владельцем 2026-12-11.
- **D. Только network-режим** — fallback, если Android-спайк провален.

## Decision

1. **Android: companion-приложение (модель C).** OMP собирает companion из закреплённого
   тега TorrServer (на дату плана — `MatriX.152`; обновление = новый пин + пересборка)
   через `gomobile bind` пакета `server/mobile/torrserverkit` (in-process;
   loopback-only bind — обязательное требование к сборке, не гарантия upstream, см.
   решение #6) → AAR → тонкое Kotlin-приложение с Foreground Service. Companion
   публикуется в отдельном репозитории (рабочее имя `omp-torrserver-companion`,
   package id `org.omp.torrserver` — к подтверждению владельцем). Установка и
   обновления выполняются внутри OMP: проверка релизов → скачивание APK → проверка
   SHA-256 → системный установщик → reconnect через `/echo`; пользователь не заходит
   на GitHub.
2. **iOS: network-режим в v1** — подключение к LAN-экземплярам (desktop/NAS TorrServer;
   mDNS `_torrserver._tcp`, ADR-018). Android companion слушает только loopback
   (решение #6) и не является LAN-сервером для iOS; раздача с телефона в LAN —
   отдельный проектный вопрос (открытые вопросы). Форма C (XCFramework in-process) —
   отложена до юрзаключения GPL и отдельного ADR (ADR-015 D3; App Store 5.2.3).
3. **TV и desktop — без изменений** (ADR-015 D1/D2; desktop — форма B, вне объёма
   companion-плана).
4. **Гейт дистрибуции:** companion-APK — derivative work TorrServer (GPL-3.0).
   Публичный релиз — только после юрзаключения GPL. До заключения — internal builds
   и sideload на свои устройства. Статус юрзаключения фиксируется явно (получено /
   риск принят / отложен); текущий статус: **отложен** (владелец 2026-12-11,
   гибрид-аудит §10.2).
5. **APK OMP чистый:** в приложении OMP нет кода/бинарников TorrServer (ADR-022 D7 —
   без динамической загрузки кода); companion — отдельный пакет, устанавливаемый
   системным установщиком (arms-length: separate app + localhost HTTP).
6. **Жизненный цикл companion:** Foreground Service (Android 14+:
   `foregroundServiceType` + уведомление + `POST_NOTIFICATIONS`); loopback-only bind —
   обязательное требование к сборке (upstream НЕ гарантирует: проверка `StartServer` —
   только probe доступности, фактический bind идёт через `settings.IPs`, по умолчанию
   все интерфейсы); верификация — обязательный гейт спайка: порт должен быть
   недоступен со второго устройства в той же Wi-Fi-сети, до прохождения проверки
   спайк не принимается; порт 8090, при занятости 8091..8100 (ADR-015 D5);
   dataDir в app-private каталоге с лимитом кэша и очисткой (ADR-015 D5); restart с
   backoff. OMP жизненным циклом companion не управляет (отдельное приложение, свой
   FGS); OMP — чистый клиент: probe → `/echo` → `TorrServerClient` (План 1).
   `LocalEngine` (start/stop/pickPort/ensureHealthy) — только desktop форма B.
7. **Без тихой установки и авто-подключения:** установка companion и подключение —
   только после явного действия пользователя (принцип ADR-018).
8. **Rust-движок (D-B) — резерв:** librqbit 9.1.0 (Apache-2.0) — второй адаптер за
   контрактом `TorrentEngine` (contracts/, Schema-first, ADR-011 D2); отдельный план
   после зелёного PR companion-плана (гибрид-аудит §6 этапы 3–4, §7.4).
9. **Состояние задач:** границы sync/device-local — ADR-017; поле `engine` в
   source-модели — ADR-019 (additive, без миграции).

## Consequences

- Android получает «всё в одном» без GPL-загрязнения APK OMP; ценой — второе
  приложение на устройстве (companion) и зависимость от системного установщика
  (подтверждение пользователем обязательно).
- iOS v1 остаётся сетевым: на устройстве без LAN-экземпляра TorrServer-функция
  недоступна, пока форма C не закрыта гейты.
- Публичная дистрибуция companion заблокирована до юрзаключения: до этого — только
  internal builds; маркетинг/публичные инструкции «скачайте companion» откладываются.
- Появление второго движка (Rust) не ломает адаптеры: контракт `TorrentEngine`
  закладывается на уровне contracts сразу (гибрид-аудит §6 этап 1).

## Security and Platform Impact

- Loopback-only bind — обязательное требование к companion, НЕ гарантия upstream
  (проверено по MatriX.152: `127.0.0.1`-bind в `StartServer` — только probe
  доступности порта; фактический слушатель биндится через `settings.IPs`, по
  умолчанию все интерфейсы). Обеспечивается и проверяется гейтом спайка: порт
  недоступен со второго устройства в той же Wi-Fi-сети. `SearchWA=true` в
  `StartServer` — допустим только после подтверждения loopback-bind гейтом;
  помечается в security-ревю.
- Loopback-bind не изолирует приложения на устройстве: любой установленный app
  обращается к `127.0.0.1:<port>` (CWE-306). API companion требует
  аутентификации вызывающей стороны (например, per-install secret, выдаваемый через
  signature-защищённый Android IPC, или эквивалент); механизм фиксируется по
  результатам спайка (фаза 1), ADR его не предрешает. До реализации границы
  аутентификации companion — только internal builds. Loopback-bind сам по себе
  аутентификацией не считается.
- Trust-model: `/stream` и `/play` без Basic auth — предупреждение показывается
  всегда при подключении к не-loopback экземпляру (ADR-015, гейт CodeRabbit PR #8
  round 2, CWE-200); онбординг `/echo`-проверка — всегда.
- Обновления companion: SHA-256 по `SHA256SUMS.txt` обязателен; только HTTPS;
  установка только через системный диалог с подтверждением пользователя; без тихой
  установки. Downgrade (установка старого APK из релизов) — явное действие.
- Секреты (Basic-креды/токены) — только secure storage платформы (ADR-015 Security,
  ADR-016 D4, ADR-023 D4); никогда в логах/конфигах/ботах хранилищ.
- Открытые вопросы (решения владельца, фиксируются при исполнении): mDNS-анонс
  companion в LAN (телефон как сервер для TV/iOS) vs loopback-only; канал
  дистрибуции OMP (Google Play vs вне Play — sideload через intent может вызвать
  вопросы Play review); имя/package id companion-репозитория; лицензия
  companion-репозитория (предложение GPL-3.0-совместимая; финал после юрзаключения);
  момент решения по release-keystore.

## Implementation / Migration

- План исполнения: `docs/superpowers/plans/2026-12-11-torrserver-companion-plan.md`
  (фазы 0–5 + follow-on Rust-движок; статус proposed).
- предусловие companion-репозитория — положительный Android-спайк (план, фаза 1);
  при провале — network-режим, вложения не делать.
- Миграции данных нет: состояние resume — OMP (`userdata`-домен, ADR-017);
  TorrServer-статус legacy не мигрируется (ADR-015 Implementation).

## Related Documents

- ADR-015 (TorrServer Integration Mode; поправка proposed — в этом же PR),
  ADR-018 (Discovery and Local Engine), ADR-019 (Torrent Library Sync),
  ADR-022 (Mobile Stack React Native, D6/D7), ADR-023 (Mobile User Data Storage).
- `docs/architecture/hybrid-torrent-engine-audit.md` (approved 2026-12-11).
- `docs/superpowers/plans/2026-12-08-torrserver-userdata-sync.md` (План 1: контракты
  `TorrServerClient`, `DiscoveryService`), `docs/superpowers/plans/2026-12-11-mobile-rn-phase2.md`.
- Upstream TorrServer: `server/mobile/torrserverkit/torrserverkit.go`, `build-ios.sh`,
  issues #646, #219 (отказ в APK); релиз `MatriX.152` (2026-11-27).