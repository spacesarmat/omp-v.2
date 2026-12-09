---
type: adr
id: ADR-021
status: approved
date: 2026-12-08
decision_owner: spacesarmat (repository owner)
tags: [adr, pairing, tv, security]
---

# ADR-021: QR Pairing and TV Discovery

## Status

Approved. Decisions приняты в рамках Phase 0 плана
`docs/superpowers/plans/2026-12-08-torrserver-userdata-sync.md`; допущения
владельца приняты как есть 2026-12-08. Discovery - ADR-018; контракт
пейринга - `06-Backend/User Data and Sync.md`.

## Context

TV/Android TV не устанавливают TorrServer и работают только с сетевым
экземпляром. Вводить пароль и URL пультом неудобно; камеры на TV
практически отсутствуют (Tizen/webOS - нет, Android TV - редки), поэтому
TV не сканирует, а показывает QR. Нужен способ связать TV с аккаунтом и
синхронизацией без ввода пароля пультом, опционально передав URL
TorrServer. Телефон/десктоп и TV не обязаны быть в одной сети (у TV может
не быть mDNS-доступа из браузерного контекста).

## Decision Drivers

- Минимум ввода на TV (пульт - худший ввод).
- Работа через интернет (телефон и TV в разных сетях).
- Секреты не попадают в QR и не логируются.
- Отзыв device token пользователем в любой момент.

## Considered Options

- **A. Backend-mediated device code (выбрано).** TV показывает QR с
  одноразовым `pairingId`; телефон/десктоп (авторизованный) сканирует и
  подтверждает; backend привязывает устройство к аккаунту и выдаёт
  revocable device token; TV получает его polling'ом. Работает через
  интернет; телефон и TV не обязаны быть в одной сети.
- **B. Прямой LAN-пейринг.** TV поднимает эфемерный HTTP/WebSocket, телефон
  отправляет данные напрямую. Плюс: без backend. Минусы: TLS/CORS, NAT,
  discovery, сложнее безопасность; только fallback для локального сценария,
  если включён.
- **C. QR только с URL источника.** Телефон кодирует URL TorrServer; TV
  сохраняет источник, но аккаунт/профили не синхронизируются - не решает
  задачу sync.
- **D. Ручной код.** TV показывает 6-8-значный код, пользователь вводит его
  на телефоне/десктопе. Fallback, если камера/QR недоступны; не сам
  достаточен (тот же device-code, но без QR). Путь одобрения по коду
  (CodeRabbit PR #8, round 2): код используется для preview-lookup
  (`GET /v1/pairing/preview?userCode=`), который возвращает `pairingId` и
  данные устройства; `POST /v1/pairing/approve` принимает `pairingId` из
  preview - подтверждение привязано к тому же pending-пейринг instance;
  approve по голому коду не принимается.

## Decision

1. **TV/Android TV не устанавливают TorrServer.** Discovery TV: Android TV
   - `NsdManager`; Tizen/webOS - нативный mDNS/SSDP-мост, если доступен на
   прошивке (spike Phase 3), иначе QR-пейринг / список URL из аккаунта /
   ручной URL (ADR-018).
2. **QR-пейринг через backend device-code flow**: TV показывает QR
   `omp://pair?v=1&id=<pairingId>&code=<userCode>&api=<host>`; телефон/
   десктоп подтверждает устройство и профиль; backend выдаёт TV device
   token; TV получает его polling'ом `GET /v1/pairing/{pairingId}`
   (1-2 с). Опционально при approve передаётся `sourceUrl` TorrServer
   (без пароля); TV просит пароль сам, если нужно.
3. **Контракт** (детали в спеке `06-Backend/User Data and Sync.md`):
   `POST /v1/pairing/start`, `GET /v1/pairing/{pairingId}`,
   `GET /v1/pairing/preview` (pre-approval lookup по `userCode`/
   `pairingId`; сессия + rate limit; CodeRabbit PR #8 round 2),
   `POST /v1/pairing/approve`, `POST /v1/pairing/{pairingId}/cancel`,
   `GET /v1/devices`, `DELETE /v1/devices/{deviceId}`; approve принимает
   `pairingId` из preview (путь ручного кода - вариант D).
4. **Fallback-цепочка**: если backend недоступен - ручной URL + локальный
   вход невозможен; предложить LAN-пейринг (B) как fallback, если включён.

## Security

- `pairingId` - uuid; `userCode` - 6-8 цифр; TTL 2-5 минут; одноразовый
  (unique index на code только для pending). Bounded reuse кода (CodeRabbit
  PR #8 rounds 3+5): код освобождается, когда пейринг вышел из pending, и
  попадает в quarantine (cooldown не меньше максимального TTL плюс запас,
  например 15 минут) перед повторным назначением; не более одного
  pending-пейринга на код. Quarantine не даёт коду, показанному одним TV,
  сразу привязаться к другому TV (`deviceName`/`platform` сообщает TV и
  могут быть подставлены). Reuse сохраняет preview-to-`pairingId` биндинг
  (approve требует pairingId из свежего preview, который показывает
  `expiresAt`), но этот биндинг не гарантирует, что код указывает на тот же TV:
  после quarantine переиспользованный код может разрешиться в новый
  pending-пейринг другого TV, и preview честно отразит данные этого
  пейринга (одобрение чужого TV остаётся остаточным риском - см. ниже).
- **Ограничение аутентификации кода (CodeRabbit PR #8 round 5, CWE-287):**
  сам по себе код не криптографически доказывает, какой TV инициировал
  пейринг: `deviceName`/`platform` - самоотчёт initiating-клиента. Зловредный
  клиент, узнавший код, может начать свой пейринг и подставить имя TV;
  preview отразит подставленные данные. Митигации: короткий TTL,
  quarantine, preview-to-`pairingId` биндинг с `expiresAt`, rate limit,
  явное подтверждение на телефоне. Остаточный риск: пользователь,
  введённый в заблуждение, может одобрить unintended устройство. Known
  limitation, решение owner подтверждено (принять с митигациями).
- **В QR нет пароля, токена сессии или URL с credentials**; `sourceUrl`
  передаётся только после подтверждения на телефоне и проходит
  SSRF-валидацию (http/https; локальные адреса - только как LAN-кандидат).
- Показывать на телефоне имя/платформу TV и запрашивать явное
  подтверждение; данные превью берутся из `GET /v1/pairing/preview` -
  единственный источник полей устройства до approve (CodeRabbit PR #8
  round 2).
- `deviceToken` - отдельный, ограниченный sync-скоуп, revocable; не равен
  refresh token пользователя; отзыв через `DELETE /v1/devices/{deviceId}`.
- `approve` требует валидную сессию; профиль должен принадлежать аккаунту.
- Rate limit на start/approve; после N неудач - блокировка.
- Аудит привязки/отзыва; `pairingId`/`userCode` не логируются в связке с
  accountId.
- **Доверенный backend (CodeRabbit PR #8, CWE-200):** все pairing-запросы
  и session credentials отправляются только настроенному доверенному
  backend клиента; `api` из QR - информационное поле и не определяет адрес
  запроса, если не сверено с доверенным backend origin; при несовпадении
  origin клиент отклоняет подтверждение до отправки.
- **Гейты CodeRabbit PR #5 (блокирующие для Phase 3):**
  - CWE-287: poll-ответ должен быть привязан к TV-only секрету (poll
    secret, выданному в start и не попадающему в QR) - иначе любой,
    узнавший `pairingId`, может подменить результат polling'а;
  - CWE-319: deviceToken/credentials - только по TLS; политика пересылки
    credentials на редиректах запрещает HTTPS-to-HTTP downgrade с creds.

## Consequences

- Backend - единственная точка доверия пейринга; его недоступность
  отключает пейринг (остаётся ручной URL).
- TV-поллинг 1-2 с - простая реализация без push-канала; WS
  (`/v1/events`) для пейринга не используется.
- `sourceUrl` из QR-пейринга - только кандидат на источник (ADR-018):
  недоверенный, креды автоматически не отправляются.
- Ручной код (D) покрывает сценарий без камеры на телефоне.

## Implementation / Migration

- Реализация: backend-домен `pairing` (План 4: таблица `device_pairings`,
  endpoints, rate limit, poll secret); клиент - TV-пейринг-экран и
  phone/desktop approve-флоу (План 5).
- Миграций нет: доменная функция новая.

## Related Documents

- ADR-015 (Integration Mode), ADR-018 (Discovery), ADR-017 (Sync),
  ADR-020 (Profiles)
- `06-Backend/User Data and Sync.md` (Pairing Protocol)
- `15-Research/TorrServer Integration.md` (QR-пейринг research)
- `docs/superpowers/plans/2026-12-08-torrserver-userdata-sync.md`
  (QR-пейринг TV, Pairing Protocol)