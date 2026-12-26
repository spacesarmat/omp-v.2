---
type: integration-spec
status: approved
date: 2026-12-08
tags: [torrserver, integration]
---

# TorrServer Integration

Спецификация интеграции TorrServer. Решения: ADR-015 (режимы), ADR-018
(discovery и локальный движок), ADR-021 (QR-пейринг TV). Исследование:
`15-Research/TorrServer Integration.md`. Старая спека
`TorrServer Local and Cloud.md` (ADR-003) сохраняется как описание
адаптеров Local/Cloud; настоящий документ - полная спецификация
интеграции вместе с user data sync.

## Режимы

1. **Сетевой (LAN/Cloud)** - на всех платформах. Экземпляр установлен
   пользователем или управляется отдельно; OMP подключается по HTTP API.
2. **On-device (loopback)** - только desktop/mobile:
   - Windows/macOS: форма B (managed sidecar) - загрузка официального
     релиза с явного согласия, SHA-256, запуск sidecar'ом, закреплённая
     версия, обновления с rollback;
   - Android Phone: форма A (экземпляр, установленный пользователем) только
     при наличии engine (AAR/exec spike), иначе только сетевой режим;
   - iOS: только сетевой режим до появления одобренной формы C (ADR-015).
3. **TV (Tizen/webOS/Android TV)**: TorrServer НЕ устанавливается; только
   сетевой экземпляр.
4. **Форма C (встроенная библиотека)** отложена до юридического заключения
   по GPL-3.0 и отдельного ADR (iOS XCFramework: iOS 18+, derivative work,
   риск App Store 5.2.3; Android: AAR отсутствует, нужен spike).
5. **OMP не распространяет бинарник TorrServer** до юрзаключения по
   conveyance; источник - только официальный GitHub/ghcr.

## Подключение и discovery

- Источники кандидатов: loopback probe диапазона `127.0.0.1:8090..8100`
  (managed engine фиксирует фактический порт в state-файле), mDNS
  `_torrserver._tcp` (TXT: `version=`, `path=/`, `https=<port>`), ручной
  URL. Дедупликация по `(host, port)`; приоритет loopback -> LAN -> Cloud.
- Проверка кандидата: `GET /echo`, `POST /settings {action:get}` (учёт
  auth), проверка TLS; статусы `ok`, `auth_required`, `self_signed`,
  `unreachable`.
- Обновление списка: при старте, смене сети, ручном refresh; без постоянного
  сканирования.
- TV: нативный mDNS/SSDP-мост (Android TV `NsdManager`, Tizen DNSSD, webOS
  Luna/SSDP - если доступен на прошивке), иначе backend-мост
  (`GET /v1/torrserver/instances`, ADR-033 - opt-in `TORRSERVER_MDNS` на
  self-hosted бэкенде в той же LAN), иначе QR-пейринг, список URL из
  аккаунта (без секретов), ручной URL. Контракт моста:
  `06-Backend/TorrServer LAN Discovery.md`.
- Subnet probe: opt-in, только desktop/mobile и Android TV, порт 8090,
  таймаут, не по умолчанию.

## API

- TorrServer: HTTP API, swagger 2.0 (`/swagger/index.html`), basePath `/`,
  порт 8090. Ключевые пути: `GET /echo`, `POST /settings`,
  `POST /torrents` (add/get/set/rem/list/drop/wipe), `POST /torrent/upload`,
  `GET /stat`, `GET /stream`, `GET /play/{hash}/{id}`, `POST /viewed`,
  `GET /subs/{hash}/{id}`, `GET /playlist`, `GET /gst/{hash}/master.m3u8`,
  `POST /cache`, `GET /storage/settings`, `POST /ssl/*`.
- HTTP Basic auth опционален (`--httpauth`, `accs.db`); TLS опционален, по
  умолчанию self-signed.
- `/stream` и `/play/{hash}/{id}` объявлены БЕЗ Basic auth: любой в сети LAN
  может открыть поток чужого экземпляра. Предупреждение о модели доверия
  сети показывается всегда при подключении к не-loopback экземпляру, в том
  числе когда Basic auth включён на других эндпоинтах (CodeRabbit PR #8);
  для формы A (user-installed) - всегда, независимо от host подключения:
  OMP не может гарантировать bind принятого процесса (CodeRabbit PR #8
  round 2).
- TorrServer хранит собственный timecode (`/viewed`), но источником истины
  resume остаётся OMP (userdata-домен).

## Локальный движок (формы A/B)

- Порт 8090; если занят - 8091..8100 с проверкой bind; только `127.0.0.1`.
- dataDir в app data, лимит кэша, очистка при удалении.
- Запуск по требованию (перед playback) или вручную; остановка при выходе;
  на mobile без фонового режима без разрешения ОС.
- Health: `GET /echo` + версия; restart с backoff; crash handling.
- Если на loopback уже есть экземпляр - второй не запускать.
- Обновления (форма B): закреплённая версия, SHA-256, rollback; GPL-3.0
  notice и ссылка на источник.
- Предупреждение о CPU/RAM/батарее/трафике; ограничение одновременных раздач.

## Безопасность

- Найденные экземпляры недоверенные: креды не отправляются автоматически;
  автоподключение без действия пользователя запрещено.
- Basic-креды - только secure storage платформы (`secretRef` в источнике);
  никогда в IndexedDB, конфигах или логах.
- Self-signed TLS - только после явного подтверждения fingerprint.
- credentials/tokens - только по TLS (гейт CWE-319, CodeRabbit PR #5);
  политика пересылки credentials на редиректах запрещает HTTPS-to-HTTP
  downgrade с creds.
- SSRF-валидация пользовательских URL источников (http/https; локальные
  адреса разрешены только как LAN-кандидат).
- Cloud: entitlement проверяется Backend (ADR-004); metadata/listing Cloud
  закрыты без активной подписки.

## Платформенные ограничения

| Платформа | On-device | Сеть | Discovery | QR |
|---|---|---|---|---|
| Windows/macOS | sidecar B / user A | LAN/Cloud | mDNS + loopback + ручной URL | сканирует QR с ТВ |
| Android Phone | только при engine (spike) | LAN/Cloud | NsdManager + ручной URL | сканирует QR с ТВ |
| Android TV | нет | LAN/Cloud | NsdManager + ручной URL + QR/cloud | показывает QR |
| iOS | XCFramework, только после решения | LAN/Cloud | NWBrowser + ручной URL | сканирует QR с ТВ |
| Tizen 4+ | нет | LAN/Cloud | native DNSSD-мост / backend-мост (ADR-033), иначе QR/cloud/manual | показывает QR |
| webOS 4+ | нет | LAN/Cloud | Luna/SSDP-мост / backend-мост (ADR-033), иначе QR/cloud/manual | показывает QR |

Не поддерживается в v1: установка TorrServer на любом TV; фоновый сервер в
mobile-приложении без разрешения ОС; mDNS напрямую из браузерного контекста
Tizen/webOS.

## Mobile-срез (Android, реализовано)

Ветка `feat/mobile-torrserver` (spec §5/§6, ADR-018/023/033):

- Discovery: backend-мост `GET /v1/torrserver/instances` (ADR-033) + native
  mDNS `NsdManager` (TurboModule `OmpNsd`, `_torrserver._tcp`); дедуп по
  `(host, port)`; probe `ok`/`auth_required`/`self_signed`/`unreachable`;
  ручной URL всегда доступен.
- TLS-доверие: fingerprint = SHA-256 публичного ключа (SPKI DER);
  self-signed только после явного подтверждения (`torrserverTrustFlow`);
  native OkHttp-клиент без redirects (credentials не пересылаются на
  downgrade, CWE-319).
- Креды: только secure storage (`src/platform/secureStore.ts`, Android
  Keystore); никогда не авто-отправляются (ADR-018).
- Привязка сети: SSID→источник (`networkBindings`); авто-switch только при
  probe `ok`; `auth_required`/`self_signed`/`unreachable` — показ экрана
  (`networkSwitch`).
- Локальный движок (форма A): entry `src/app/engine.ts` (rust-local);
  enable/select — только явные действия пользователя, автозапуск запрещён.
- Backend auth: email-логин (`src/services/backendAuth.ts`).
- UI: `TorrServerScreen` + `AuthModal`; startup gate `torrserverGate`
  (home iff активный источник reachable ИЛИ локальный движок enabled+healthy).

## Лицензия

- TorrServer - GPL-3.0. Распространение бинарника (sidecar, в комплекте,
  через Cloud) - conveyance: исходный код (или письменное предложение),
  текст лицензии, раскрытие изменений модифицированных сборок.
- До юридического заключения OMP бинарник не распространяет; форма B
  (runtime download) требует отдельного юрвопроса о conveyance.
- OMP Cloud в v1 не распространяет модифицированный TorrServer.

## Приёмка

1. Сетевой режим работает на всех платформах; TV - только сетевой.
2. On-device: managed sidecar на Windows/macOS с consent + checksum;
   loopback-only bind; health и restart.
3. Discovery находит loopback- и mDNS-экземпляры; ручной URL всегда доступен.
4. TV-пейринг по ADR-021: QR без секретов, device token revocable.
5. Креды никогда не попадают в IndexedDB и логи.
6. Пользователь предупреждён о unauthenticated `/stream` при подключении к
   любому не-loopback экземпляру (независимо от Basic auth на других
   эндпоинтах) и для любого экземпляра формы A.

## Related Documents

- ADR-003, ADR-004, ADR-015, ADR-018, ADR-021
- `06-Backend/User Data and Sync.md` (userdata и sync)
- `15-Research/TorrServer Integration.md`
- `docs/superpowers/plans/2026-12-08-torrserver-userdata-sync.md`