---
type: adr
id: ADR-018
status: approved
date: 2026-12-08
decision_owner: spacesarmat (repository owner)
tags: [adr, torrserver, discovery, lifecycle]
---

# ADR-018: TorrServer Discovery and Local Engine

## Status

Approved. Decisions приняты в рамках Phase 0 плана
`docs/superpowers/plans/2026-12-08-torrserver-userdata-sync.md`; допущения
владельца приняты как есть 2026-12-08. Исследование:
`15-Research/TorrServer Integration.md`. Режимы on-device - ADR-015.

## Context

TorrServer может работать на самом устройстве (loopback) или в сети (LAN/
Cloud). Пользователю нужно подключение экземпляра минимум трением. mDNS
анонс upstream (`_torrserver._tcp`, TXT `version=`, `path=/`, `https=<port>`,
включается `EnableBonjour`) не покрывает loopback-случай (loopback-интерфейсы
исключаются из анонса) и недоступен из браузерного контекста Tizen/webOS.
Локальный движок (forms A/B по ADR-015) требует жизненного цикла: порт,
dataDir, запуск/остановка, health, обновления.

## Decision Drivers

- Подключение экземпляра за минимум действий пользователя на каждой платформе.
- Найденные экземпляры недоверенные: никаких автоматических кредов.
- Нет постоянного сканирования (батарея mobile).
- Единственный код жизненного цикла для форм A/B на desktop.

## Considered Options (discovery on TV)

- **A. Нативный mDNS/SSDP-мост**: Android TV `NsdManager` + `MulticastLock`;
  Tizen native DNSSD в сервисном приложении; webOS Luna/SSDP, если доступен
  на прошивке. Лучший UX, но требует нативного модуля и spike на firmware.
- **B. QR-пейринг с телефоном/десктопом** (рекомендуемый fallback для
  Tizen/webOS): телефон находит сервер по mDNS, при пейринге передаёт URL на
  TV (без пароля); TV сохраняет источник и просит пароль, если нужно.
- **C. Список источников из аккаунта**: URL сохраняются в аккаунт (опционально,
  без секретов), TV забирает список после входа; раскрывает топологию сети.
- **D. Subnet probe с TV**: только через нативный HTTP-мост (CORS/TLS в
  браузере), не по умолчанию.
- **E. Ручной URL**: всегда доступен как последний fallback; на TV вводится
  пультом.

## Decision

### Discovery

1. **Источники кандидатов**: loopback probe диапазона
   `127.0.0.1:8090..8100` (managed engine фиксирует фактический порт в
   state-файле, OMP читает его первым; CodeRabbit PR #8), mDNS
   `_torrserver._tcp`, ручной URL. Дедупликация по `(host, port)` и имени
   экземпляра; приоритет: loopback -> LAN -> Cloud.
2. **Платформенный mDNS**: desktop - Rust `mdns-sd` (Tauri); Android
   (phone/TV) - `NsdManager`; iOS - `NWBrowser`/`NetService`; Tizen/webOS -
   нативный мост (DNSSD/Luna-SSDP), если доступен на целевой прошивке
   (проверяется spike'ом Phase 3), иначе fallback-цепочка B -> C -> E.
3. **Проверка кандидата**: `GET /echo`, `POST /settings {action:get}` (учёт
   auth), проверка TLS; статусы: `ok`, `auth_required`, `self_signed`,
   `unreachable`.
4. **Обновление списка**: при старте, смене сети, ручном refresh; TTL/expiry
   записей; без постоянного сканирования.
5. **TV**: ручной URL / QR-пейринг (ADR-021) / список URL из аккаунта без
   секретов; пароль вводится на TV и никогда не передаётся в QR.
6. **Subnet probe**: опционально, только desktop/mobile и Android TV, opt-in,
   порт 8090, таймаут, не по умолчанию; Tizen/webOS - только через нативный
   HTTP-мост.

### Локальный движок (формы A/B, ADR-015)

7. **Порт**: 8090; если занят - 8091..8100 с проверкой bind; слушать только
   `127.0.0.1`.
8. **dataDir**: app data (`<appdata>/torrserver`), лимит кэша, очистка при
   удалении.
9. **Запуск/остановка**: по требованию (перед playback) или вручную;
   остановка при выходе; на mobile без фонового режима без разрешения ОС.
   Если на loopback уже есть экземпляр - второй не запускать, подключиться к
   существующему.
10. **Health**: `GET /echo` + версия; restart с backoff; crash handling.
11. **Обновления** (форма B): закреплённая версия, SHA-256 checksum,
    rollback; источник - только официальный GitHub/ghcr; GPL-3.0 notice и
    ссылка на источник, если OMP распространяет бинарник.
12. **Ресурсы**: предупреждение о CPU/RAM/батарее/трафике; ограничение
    одновременных раздач.

## Security

- Найденные экземпляры недоверенные: креды не отправляются автоматически
  (ни на один хост, отличный от явно сохранённого источника пользователя).
- Self-signed TLS - подключение только после явного подтверждения
  fingerprint пользователем; fingerprint хранится в источнике (`tlsFingerprint`).
- Basic-креды - только secure storage (`secretRef`); в IndexedDB значения не
  попадают (ADR-016).
- Автоподключение без действия пользователя запрещено; пользователь явно
  выбирает источник при первом подключении.

## Consequences

- На Tizen/webOS UX обнаружения зависит от доступности нативного моста на
  конкретной прошивке; гарантированный путь - QR/ручной URL.
- mDNS-код платформенно разный (4 реализации), но инкапсулирован за
  интерфейсом `DiscoveryProvider` (План 1).
- Форма B несёт ответственность за жизненный цикл процесса и обновления;
  форма A - только онбординг и проверка `/echo`.
- Subnet probe opt-in: баланс между удобством и шумом в сети пользователя.

## Implementation / Migration

- Реализация: `modules/torrserver` discovery-сервис и платформенные
  провайдеры (План 1, Tasks 1.4-1.6); локальный движок - sidecar-адаптер
  `apps/*` (desktop).
- Legacy-источники не мигрируются: список источников строится заново
  (device-local store `torrserverSources`, ADR-016).

## Related Documents

- ADR-015 (TorrServer Integration Mode), ADR-021 (QR Pairing and TV
  Discovery), ADR-016 (Device User Data Store)
- `15-Research/TorrServer Integration.md` (mDNS facts, TV discovery limits)
- `docs/superpowers/plans/2026-12-08-torrserver-userdata-sync.md` (Discovery,
  План 1)