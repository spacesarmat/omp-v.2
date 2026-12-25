---
type: adr
id: ADR-032
status: approved
date: 2026-12-25
decision_owner: spacesarmat (repository owner)
tags: [adr, security, transport, tv, lan]
---

# ADR-032: LAN Plaintext Transport for Self-Hosted Backend

## Status

Approved. Решение владельца «Вариант А» (2026-12-25) в рамках
TV-device-test follow-up (PR #76); дизайн —
`docs/superpowers/specs/2026-12-25-lan-backend-transport-design.md`.

## Context

`backend/cmd/omp-server` — self-host бинарь: пользователь запускает его на
своей машине (ПК/домашний сервер), клиенты подключаются по LAN. TV
(webOS 4+) — первоклассная платформа (жёсткое требование совместимости), и
для packaged TV-приложения (IPK) оригином выступает сам TV, поэтому
адрес бэкенда задаётся через `backendConfig` (`omp.config.v1`). Текущее
правило валидации принимало `http://` только для loopback-хостов; TV не
мог указать `http://192.168.1.x:порт` — продуктовый сценарий «TV в
домашней сети ↔ self-hosted бэкенд» был заблокирован. Комментарий в коде
сам признавал противоречие («LAN TV backend over http is the expected dev
setup»). Security Principles («HTTPS для внешних соединений») не нарушают
картину: LAN-бэкенд не является внешним соединением; правило для
публичных хостов сохраняется без изменений.

## Decision Drivers

- TV не может пройти интерактивное принятие self-signed сертификата
  (chromium в webOS) — TLS-путь на целевой платформе не работает.
- Живой TV E2E (логин/sync/re-pairing на устройстве) требует LAN-транспорта.
- Не ослаблять https-правила и не разрешать plaintext за пределами
  приватных сетей.
- Минимальное изменение (валидация клиента), ноль зависимостей.

## Considered Options

- **A. http-исключение для RFC1918 (выбрано).** `http://` принимается для
  loopback (как раньше) и приватных IPv4-диапазонов 10.0.0.0/8,
  172.16.0.0/12, 192.168.0.0/16. Имена хостов (не IP) — запрещены (никаких
  DNS-догадок о приватности). Прецедент: TorrServer работает по LAN http,
  TLS опционален.
- **B. TLS на бэкенде (self-signed).** Отклонено: chromium в webOS 4 не
  даёт принять self-signed сертификат в webview без пользовательского
  жеста/исключения — фактически блокирует целевую платформу; установка CA
  на TV нереалистична.
- **C. Бэкенд раздаёт клиент (same-origin).** Отклонено как замена: для
  packaged TV-приложения оригином остаётся TV, конфигурируемый URL всё
  равно нужен; плюс новый backend-функционал (static serving). Может быть
  отдельным улучшением hosted-сценария позже.

## Decision

`isValidBaseUrl` в `apps/client/src/config/backendConfig.ts` принимает
`http://` тогда и только тогда, когда хост — loopback (существующее
правило) или dotted-quad IPv4 из RFC1918-диапазонов (`isPrivateLanHost`).
`https://` — без изменений (любой хост). Сохранённые значения
(`readPersistedBaseUrl`) валидируются тем же правилом. Правило
симметрично для всех платформ (`?platform=` не используется).

## Consequences

- Bearer-сессия (JWT) и user-data передаются в cleartext ВНУТРИ домашней
  LAN — принятый риск владельца; MITM внутри той же сети возможен.
  Вне приватных диапазонов plaintext по-прежнему запрещён.
- Userinfo (`@`) и `\` в base URL запрещены целиком (для всех схем):
  WHATWG резолвит реальный хост ПОСЛЕ последнего `@`, поэтому URL вида
  «http://192.168.1.1:8080» + «@evil.com» иначе проходил бы как
  «приватный», а Bearer уходил бы на публичный хост в plaintext
  (final-review Critical, Greptile PR #77 P2).
- SSRF-поверхность не расширяется: валидация остаётся клиентской, правило
  только разрешает соединение к уже выбранному пользователем LAN-хосту.
- Клиенты, работавшие с loopback/https, не меняют поведение.
- **CORS (реализовано в omp-server, 2026-12-25):** валидация лишь снимала
  клиентский запрет; кросс-ориджинный запрос LAN-http с webOS требует,
  чтобы обслуживающая сторона отвечала CORS-заголовками и на `OPTIONS`
  preflight (`Content-Type: application/json` + `Authorization` триггерят
  preflight; LG документирует CORS-поведение webOS TV). `omp-server`
  отвечает middleware `withCORS`: preflight 204 + ACAO `*`,
  `Methods: GET/POST/DELETE/OPTIONS`, `Headers: Authorization,
  Content-Type, X-Client-Version, X-Pairing-Secret`, `Expose-Headers:
  Retry-After` (429-backoff пейринга). ACAO `*` безопасен: авторизация
  Bearer-in-header, cookies нет — злой странице заголовки ничего не дают
  без токена. Live-проверка preflight через реальный сервер — 2026-12-25.
- Следующий шаг: живой TV E2E (логин/sync) с LAN-бэкендом — после
  решения по CORS.

## Related

- TorrServer-транспорт сохраняет собственное правило «http credentials
  loopback-only» (ADR-015/018, research-док); оно НЕ меняется этим ADR и
  отныне отличается от правила бэкенда — расхождение осознанное
  (TorrServer-credentials опциональны, Basic; бэкенд-сессия — основная
  секретная поверхность клиента).
- Security Principles: «HTTPS для внешних соединений» — LAN-бэкенд
  трактуется как не-внешнее соединение; публичные хосты остаются
  https-only.
- Требование к валидации без query/fragment в base URL — Greptile P2
  (существующее), сохраняется.
