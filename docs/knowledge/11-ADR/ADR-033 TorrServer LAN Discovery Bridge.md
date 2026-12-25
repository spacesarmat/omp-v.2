---
type: adr
id: ADR-033
status: proposed
date: 2026-12-25
decision_owner: spacesarmat (repository owner) — approval pending
tags: [adr, torrserver, discovery, mdns, backend]
---

# ADR-033: TorrServer LAN Discovery — Backend Bridge (opt-in) and Client-Native Providers

## Status

Proposed 2026-12-25. Владелец одобрил подготовку ADR (вопрос-решение
2026-12-25); реализация — только после одобрения этого ADR. ADR дополняет
утверждённый ADR-018, не меняет его решение.

## Context

- ADR-018 (approved) фиксирует discovery: mDNS `_torrserver._tcp` + loopback
  probe + ручной URL; платформенные провайдеры за интерфейсом
  `DiscoveryProvider` (`modules/torrserver/src/discovery/service.ts`); TV —
  нативный мост, если прошивка его даёт, иначе fallback-цепочка
  QR → список из аккаунта → ручной URL.
- Платформенные mDNS-провайдеры не реализованы (TV/web-рантайм получает
  `[null]`, `mdnsUnavailable = true`); mobile/desktop-приложения вне текущего
  объёма работ.
- `omp-server` — self-host бинарь в LAN пользователя (ADR-032). Мост mDNS на
  хосте бэкенда может находить экземпляры и отдавать их по
  аутентифицированному HTTP-эндпоинту — путь discovery для TV/web-рантайма,
  не зависящий от прошивки (Tizen DNSSD / webOS Luna-SSDP не проверены на
  целевых firmware).
- Upstream TorrServer анонсирует `_torrserver._tcp` (TXT `version=`, `path=/`,
  `https=<port>`) только при `EnableBonjour`; loopback из анонса исключён
  (research-док 2026-12-08, Verified Facts).

## Decision Drivers

- TV (Tizen/webOS) web-рантайм не имеет mDNS — нужен путь без firmware-спайка.
- Без постоянного сканирования (ADR-018); найденные экземпляры недоверенные;
  creds никогда автоматически (ADR-018 Security).
- Cloud-хост бэкенда не видит LAN пользователя — мост обязан быть opt-in.
- Минимум новых зависимостей backend (Go); библиотека — MIT, активное
  сопровождение (Dependency Control).

## Considered Options

- **A. Backend mDNS-мост (opt-in).** `omp-server` бравозит `_torrserver._tcp`
  под флагом (по умолчанию off); аутентифицированный
  `GET /v1/torrserver/instances` отдаёт метаданные найденных и проверенных
  (`/echo`) экземпляров (host, port, https, version, status); клиент
  использует список как `DiscoveryProvider` (rank `mdns`). Новая Go-зависимость.
- **B. Только клиентские нативные провайдеры (ADR-018 как есть).** desktop —
  Rust `mdns-sd`, Android — `NsdManager`, iOS — `NWBrowser`; TV остаётся на
  QR/ручной/списке из аккаунта. Без backend-зависимости; TV-discovery
  ограничен до firmware-спайка.
- **C. Гибрид (предложен).** B — как зафиксировано в ADR-018 (отдельная задача);
  A — opt-in флаг для self-hosted-деплоев; TV при доступном мосте использует
  его список, иначе fallback-цепочка ADR-018 (QR → cloud/manual).

## Decision (proposed)

**Вариант C**, мост по умолчанию off.

Библиотека моста: `github.com/enbility/zeroconf` (MIT; активный форк
grandcat/zeroconf; browse + TXT API; последний коммит 2026-11-30 по состоянию
опроса 2026-12-25). Альтернатива — `github.com/pion/mdns` (MIT, активная
экосистема). `hashicorp/mdns` — не поддерживается (issue #51, закрыт
2026-06-11). Транзитивные зависимости и license-файлы проверить на этапе
реализации (`go mod graph`, Dependency Control).

Контракт эндпоинта (спецификация в `06-Backend` и `09-API` после одобрения):
Bearer-сессия; rate limit по аккаунту; только метаданные, без creds и токенов;
выбор экземпляра пользователем, SSRF-валидация и правило «creds не
автоматически» — по ADR-018/спеке TorrServer Integration.

## Security

- Найденные экземпляры недоверенные: никаких автоматических подключений и
  кредов (ADR-018 Security; спека TorrServer Integration).
- В списке — только host/port/https/version/status; `/stream`-модель доверия
  LAN и предупреждение пользователя не меняются.
- Мост off по умолчанию: cloud-деплой не получает поверхность и шум в сети.
- Plaintext LAN для сессии бэкенда — правило ADR-032; TorrServer-креды
  остаются loopback-only (осознанное расхождение ADR-032 Related).

## Platform Verification Plan (spike до sign-off реализации)

1. Windows-хост: `omp-server` с мостом + Docker TorrServer
   (`ghcr.io/yourok/torrserver`, `EnableBonjour`); кросс-проверкаbrowse через
   avahi/`dns-sd`.
2. Firewall Windows: правило UDP 5353 (in/out) — задокументировать.
3. webOS 4+: CDP-чекал `GET /v1/torrserver/instances` на живом TV (staging
   192.168.1.121), рендер в discovery-UI клиента.
4. Негатив: мост off → эндпоинт недоступен, fallback-цепочка не меняется.

## Consequences

- TV получает LAN-discovery без firmware-спайка при self-hosted бэкенде в той
  же LAN.
- Cloud-деплой: мост off, поведение не меняется.
- Одна новая backend-зависимость, за флагом; CI по умолчанию не затронут.
- ADR-018 не изменён; клиентские нативные провайдеры — отдельная задача плана.

## Related Documents

- ADR-015 (TorrServer Integration Mode), ADR-018 (Discovery and Local Engine),
  ADR-021 (QR Pairing and TV Discovery), ADR-032 (LAN Plaintext Transport).
- `07-Integrations/TorrServer Integration.md`,
  `15-Research/TorrServer Integration.md` (mDNS facts, EnableBonjour).
- Опрос библиотек 2026-12-25: hashicorp/mdns issue #51; enbility/zeroconf;
  pion/mdns; grandcat/zeroconf.