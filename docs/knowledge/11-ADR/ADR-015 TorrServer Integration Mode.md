---
type: adr
id: ADR-015
status: approved
date: 2026-12-08
decision_owner: spacesarmat (repository owner)
tags: [adr, torrserver, integration, license]
---

# ADR-015: TorrServer Integration Mode

## Status

Approved. Decisions приняты в рамках Phase 0 плана
`docs/superpowers/plans/2026-12-08-torrserver-userdata-sync.md`; допущения
владельца приняты как есть 2026-12-08. Исследование:
`15-Research/TorrServer Integration.md`.

## Context

OMP v.2 должен воспроизводить потоки через TorrServer. TorrServer распространяется
под GPL-3.0; на TV-платформах запуск серверного процесса невозможен в
принципе (Tizen 4+, webOS 4+) или ограничен (Android TV: запуск внешнего
бинарника из data-каталога ограничен, готовой дистрибуции engine нет); на iOS сервер возможен только in-process (XCFramework,
iOS 18+, derivative work GPL, риск App Store 5.2.3); на Android нет готового
AAR. ADR-003 уже разделяет TorrServer Local и Cloud адаптеры; ADR-004 требует
активной подписки для Cloud.

## Decision Drivers

- Минимизация GPL-обязательств OMP до юридического заключения (conveyance).
- Единый UX воспроизведения на всех платформах при разных топологиях.
- TV не может хостить сервер - только сетевой экземпляр.
- Безопасность LAN-экземпляров (unauthenticated `/stream`, опциональный Basic auth).

## Considered Options

- **A. Только сеть (user-installed)**: минимум юридических обязанностей; минус -
  нет «всё в одном» на iOS/Android.
- **B. Сеть + managed install (desktop/mobile)**: OMP скачивает официальный
  релиз, проверяет SHA-256 и запускает sidecar; юридически - вопрос conveyance
  открыт; источник только официальный GitHub/ghcr.
- **C. Встроенная библиотека** (iOS XCFramework / Android AAR): максимальный UX,
  но derivative work GPL-3.0, iOS 18+, App Store 5.2.3, Android AAR отсутствует.
- **D. OMP Cloud-прокси**: единый серверный TorrServer; расходы, злоупотребления,
  ответственность за распространяемый контент; не в v1.

## Decision

1. **Поддерживаются оба режима**: сетевой (LAN/Cloud) - на всех платформах;
   on-device (loopback) - только desktop/mobile. **На TV TorrServer не
   устанавливается** (Tizen/webOS/Android TV работают только с сетевым
   экземпляром).
2. **Форма on-device**: Windows/macOS - **B (managed sidecar)**: скачивание
   официального релиза в рантайме с явного согласия пользователя, проверка
   SHA-256 (и подпись, если есть), запуск sidecar'ом (Tauri), закреплённая
   версия, checksum-rollback. Android Phone - **A (экземпляр, установленный
    пользователем)** только при наличии engine (AAR/exec spike, платформенная
    матрица плана), иначе только сетевой режим. iOS - только сетевой режим до
    появления одобренной формы C (XCFramework после юрзаключения).
3. **Форма C (встроенная библиотека)** отложена: только после отдельного
   юридического заключения по GPL-3.0 и отдельного ADR.
4. **OMP не распространяет бинарник TorrServer** (не включает его в установщик)
   до юридического заключения по conveyance; источник загрузки - только
   официальный GitHub/ghcr.
5. **Жизненный цикл локального экземпляра**: порт 8090, при занятости
   8091..8100 с проверкой bind; слушать только `127.0.0.1`; dataDir в app data
   с лимитом кэша и очисткой при удалении; запуск по требованию (перед
   playback) или вручную; остановка при выходе; health - `GET /echo` + версия;
   restart с backoff; обновления по закреплённой версии с checksum и rollback;
   если на loopback уже есть экземпляр - подключиться к существующему, второй
   не запускать; на mobile фоновый сервер - только с разрешения ОС.
6. **OMP Cloud** в v1 не распространяет модифицированный TorrServer; Cloud
   экземпляры клиента подключаются к officially hosted/управляемым серверам
   пользователя; подписочная модель - ADR-004.

## Consequences

- iOS/Android: ограничения формы C (iOS 18, GPL derivative work, App Store
  5.2.3; Android - spike gomobile/AAR и юрзаключение) фиксируют «сеть + A/B»
  как единственный путь в v1.
- TV: только LAN/Cloud; обнаружение и пейринг - ADR-018 и ADR-021.
- Managed install на desktop: поддержка жизненного цикла процесса (bind-проверки,
  restart, обновления) - ответственность OMP-кода, не GPL-кода.
- Пользовательские on-device экземпляры (форма A) не покрываются OMP-обновлениями;
  онбординг и проверка `/echo` обязательны.

## Security and Platform Impact

- Basic-креды TorrServer хранятся только в secure storage платформы
  (Keychain/Keystore/DPAPI); никогда в IndexedDB, конфигах или логах.
- Self-signed TLS экземпляра - подключение только после явного подтверждения
  fingerprint пользователем.
- `/stream` и `/play/{hash}/{id}` не требуют Basic auth: предупреждение о
  модели доверия сети (любой в LAN может открывать поток) показывается
  всегда при подключении к не-loopback экземпляру, в том числе когда Basic
  auth включён на других эндпоинтах (гейт CodeRabbit PR #8). Для формы A
  (user-installed) предупреждение показывается всегда, независимо от того,
  что OMP подключается к `127.0.0.1`: OMP не может гарантировать bind
  принятого процесса (TorrServer при пустом `--ip` слушает все интерфейсы);
  onboarding может проверить loopback-only bind, но до проверки действует
  предупреждение (CodeRabbit PR #8 round 2, CWE-200). `/echo`-проверка и
  onboarding без изменений.
- Найденные экземпляры недоверенные: креды не отправляются автоматически;
  автоподключение без действия пользователя запрещено (ADR-018).
- Локальный экземпляр слушает только loopback; embedded-режим upstream
  (`StartServer`) тоже только loopback - совпадает с моделью.

## Implementation / Migration

- Клиентские адаптеры `modules/torrserver` (План 1) и платформенные sidecar-
  адаптеры в `apps/*` следуют этому ADR.
- Онбординг формы A: ссылка на официальные релизы, инструкция, проверка `/echo`.
- Legacy-данные TorrServer-статуса не мигрируются: источником истины resume
  остаётся OMP (`userdata`-домен, ADR-017).

## Related Documents

- `15-Research/TorrServer Integration.md` (лицензионный анализ, факты API/mDNS)
- ADR-003 (TorrServer Local and Cloud), ADR-004 (Cloud Subscription Requirement)
- ADR-018 (Discovery and Local Engine), ADR-021 (QR Pairing and TV Discovery)
- `docs/superpowers/plans/2026-12-08-torrserver-userdata-sync.md` (План 0, План 1)

## Поправка (proposed — не в силе)

> Черновик от 2026-12-11 (гибрид-аудит §7.2; фаза 0 плана
> `docs/superpowers/plans/2026-12-11-torrserver-companion-plan.md`). Статус файла
> не меняется (approved); поправка вступает в силу только после утверждения
> ADR-024 владельцем и записи в Decision Log.

- **D2 (Android Phone).** Форма A дополняется companion-моделью: поскольку
  официального APK/AAR не существует (резис-рекон 2026-12-11), OMP собирает
  companion сам из закреплённого тега upstream TorrServer (gomobile bind → AAR →
  Foreground Service, in-process, loopback-only), публикует его в отдельном
  репозитории и устанавливает/обновляет внутри приложения (ADR-024). Предусловие —
  положительный результат Android-спайка (план companion, фаза 1); при провале —
  только сетевой режим.
- **D3/D4 (дистрибуция).** Companion-APK — derivative work TorrServer (GPL-3.0):
  публичный релиз — только после юрзаключения GPL; internal builds и sideload на
  свои устройства допустимы до него. В APK OMP нет кода/бинарников TorrServer
  (arms-length: отдельное приложение + localhost HTTP; ADR-022 D7). Требование D4
  «источник загрузки — только официальный GitHub/ghcr» относится к desktop форме B
  (managed sidecar) и на companion-модель не распространяется: companion — сборка
  проекта OMP из исходников upstream с закреплённым пином тега.
- **Фактическая корректировка (раздел Security).** Утверждение «embedded-режим
  upstream (`StartServer`) тоже только loopback» неточно (проверено по MatriX.152:
  `127.0.0.1`-bind в `StartServer` — только проверка доступности порта, слушатель
  сразу закрывается; фактический слушатель биндится через `settings.IPs`, по
  умолчанию все интерфейсы). Loopback-only фиксируется как обязательное требование
  к companion с гейтом спайка (ADR-024, решение #6). Корректировка утверждённого
  текста — при утверждении поправки.