---
type: adr
id: ADR-033
status: approved
date: 2026-12-25
decision_owner: spacesarmat (repository owner)
tags: [adr, torrserver, discovery, mdns, backend]
---

# ADR-033: TorrServer LAN Discovery — Backend Bridge (opt-in) and Client-Native Providers

## Status

Approved 2026-12-25 (владелец выбрал вариант C в вопросе-решении; реализация
backend-моста и spike выполнены в тот же день). ADR дополняет утверждённый
ADR-018, не меняет его решение.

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

## Decision (approved)

**Вариант C**, мост по умолчанию off (`TORRSERVER_MDNS`).

Библиотека моста (итог Dependency Control на этапе реализации):
`github.com/libp2p/zeroconf/v2 v2.2.0` (MIT) — канонический импорт для линии
grandcat/zeroconf: `enbility/zeroconf` объявляет в своём go.mod путь
`libp2p/zeroconf/v2`, поэтому прямой импорт невозможен; upstream TorrServer
сам использует grandcat/zeroconf. Транзитивные: `miekg/dns`, `golang.org/x/net`
(уже в дереве). `hashicorp/mdns` — не поддерживается (issue #51).

Контракт эндпоинта (реализовано): `GET /v1/torrserver/instances`; auth —
session или device token (TV после QR-пейринга держит device token);
rate limit 10/min/аккаунт (429 + Retry-After); ответ
`{"instances":[{instanceName, host, port, httpsPort?, version?, path?,
status}]}`, где status — результат /echo-пробы с хоста бэкенда (`ok` /
`unverified`); один экземпляр на каждый анонсированный IPv4 (хост бэкенда не
знает, какой адрес Reachable для клиента — клиент пробует сам); только
метаданные, без creds и токенов; выбор экземпляра пользователем, SSRF-валидация
и правило «creds не автоматически» — по ADR-018/спеке TorrServer Integration.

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

## Spike Results (2026-12-25, выполнено)

- TorrServer MatriX.152 (Windows amd64 binary, release-ассет; data dir +
  `EnableBonjour` через `POST /settings`) анонсировал `_torrserver._tcp`
  (лог upstream: «Bonjour: advertising TorrServer as _torrserver._tcp»).
  Docker-путь для spike не использован: мDNS-анонс из контейнера
  (WSL2/NAT) анонсирует контейнерный IP, недостижимый из LAN.
- Мост обнаружил все анонсированные IPv4 хоста; endpoint отдал их с
  TXT-метаданными (version=MatriX.152, path=/) и /echo-статусами
  (`ok` для достижимых адресов, `unverified` для VPN/HNS-адаптеров и
  192.168.1.101 — ещё одного адреса tego же хоста, где /echo-проба
  не прошла, вероятно иной профиль firewall интерфейса).
- Endpoint проверен из этого же ПК (session token, 200) и с живого webOS 4
  TV через CDP (fetch из iframe-рантайма приложения, 200 + полный список).
  Рендер в discovery-UI клиента не выполнен: TorrServer-UI в клиенте ещё не
  подключён (отдельная задача плана).
- avahi/`dns-sd` на Windows недоступны — кросс-проверка двумя независимыми
  сигналами: лог анонса upstream + результаты browse моста (совпали).
- Firewall: системное правило «mDNS (UDP-In)» (Inbound Allow, Enabled) уже
  покрывает inbound UDP 5353; outbound разрешён по умолчанию; spike прошёл
  без кастомных правил.
- Негатив: без `TORRSERVER_MDNS` endpoint отвечает 404, мост-горутин не
  стартует (лог без «bridge enabled»).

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
  `15-Research/TorrServer Integration.md` (mDNS facts, EnableBonjour),
  `06-Backend/TorrServer LAN Discovery.md` (контракт моста и endpoint).
- Опрос библиотек 2026-12-25: hashicorp/mdns issue #51; enbility/zeroconf;
  pion/mdns; grandcat/zeroconf.