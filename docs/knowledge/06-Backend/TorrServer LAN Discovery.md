---
type: domain
status: approved
date: 2026-12-25
tags: [backend, torrserver, discovery, mdns]
---

# TorrServer LAN Discovery

Контракт backend-моста обнаружения TorrServer в LAN пользователя. Решения:
ADR-033 (backend bridge, opt-in), ADR-018 (discovery architecture), ADR-021
(QR pairing), ADR-032 (LAN plaintext). Интеграция TorrServer:
`07-Integrations/TorrServer Integration.md`; факты mDNS:
`15-Research/TorrServer Integration.md`.

## Назначение

Self-hosted бэкенд (`omp-server`, ADR-032) может находиться в той же LAN, что
и экземпляры TorrServer пользователя. Мост на хосте бэкенда бравозит
DNS-SD `_torrserver._tcp` и отдаёт найденные экземпляры аутентифицированным
клиентам - путь discovery для TV/web-рантайма без mDNS в рантайме
(ADR-018: TV - нативный мост/QR/cloud/ручной URL). Мост - opt-in:
переменная окружения `TORRSERVER_MDNS` (`1`/`true`), по умолчанию off;
cloud-деплой поверхности не получает.

## Мост (backend/internal/mdnsbridge)

- Библиотека: `github.com/libp2p/zeroconf/v2` (MIT; канонический импорт для
  линии grandcat/zeroconf; upstream TorrServer использует grandcat/zeroconf).
- Browse `_torrserver._tcp` (домен `local`); анонсы TorrServer (MatriX.152,
  `EnableBonjour`) несут TXT `version=`, `path=/`, `https=<port>`.
- На каждый анонсированный IPv4 - отдельный экземпляр (хост бэкенда не знает,
  какой адрес достижим для клиента); loopback/`localhost`/пустой хост
  отбрасываются; дедупликация по `host:port`.
- `/echo`-проба с хоста бэкенда (2s timeout, тело - короткий version-токен):
  `status=ok` при правдоподобном ответе, иначе `unverified`. Probe - это
  здоровье с хоста бэкенда, НЕ reachability клиента: клиент пробует сам
  (ADR-018: экземпляры недоверенные).
- Ошибка browse - ретрай через 500ms с логом; отмена ctx останавливает мост.
- Zeroconf-адаптер (`backend/cmd/omp-server/mdns.go`, PR #79/#80): zeroconf
  закрывает entries-канал при завершении mainloop, поэтому оба receive
  используют two-value форму (`e, ok`); закрытый канал никогда не передаёт
  nil в `translateEntries` (nil-deref panic). Возврат: ошибка browse или
  `ctx.Err()`. Регрессионные тесты в `mdns_test.go` (замена `browseFn`:
  закрытие до результата, буферизованные записи + закрытие, ошибка browse).

## Эндпоинт GET /v1/torrserver/instances

- Auth: session или device token (`authSync`; TV после QR-пейринга держит
  device token). Без/невалидный bearer - 401.
- Rate limit: 10/min/аккаунт (fixed window); перебор - 429 + `Retry-After`.
- Мост выключен (флаг off) - 404 (эндпоинт недоступен, негативная проверка
  ADR-033).
- Ответ 200:

```json
{
  "instances": [
    {
      "instanceName": "TorrServer",
      "host": "192.168.1.121",
      "port": 8090,
      "httpsPort": "8443",
      "version": "MatriX.152",
      "path": "/",
      "status": "ok"
    }
  ]
}
```

  Поля: `instanceName` (DNS-SD instance), `host` (IPv4), `port`,
  `httpsPort?` (TXT `https=`), `version?` (TXT `version=` либо тело /echo),
  `path?` (TXT `path=`), `status` (`ok`|`unverified`). Только метаданные:
  никаких credentials, токенов и внутренних адресов бэкенда.
- Ошибки: `{"error":"rate_limited"}` (429), `{"error":"unauthorized"}` (401).

## Безопасность

- Экземпляры недоверенные: клиент НЕ подключается автоматически и НЕ отправляет
  креды (ADR-018 Security; правило «creds не автоматически»).
- Выбор экземпляра - за пользователем; SSRF-валидация и предупреждение о
  `/stream`-модели доверия LAN - на клиенте (спека TorrServer Integration).
- Мост off по умолчанию: нет поверхности и multicast-шума в cloud-деплое.
- Сессия бэкенда по plaintext LAN - правило ADR-032.

## Использование клиентом

Список endpoint'а - один из источников `DiscoveryService`
(`modules/torrserver/src/discovery/service.ts`, rank `mdns`); fallback-цепочка
ADR-018 (QR → cloud → ручной URL) не меняется. Клиентские нативные mDNS-
провайдеры (desktop/mobile) - отдельная задача ADR-018. TorrServer-UI в
`apps/client` подключён к endpoint'а моста: `createTorrServerDiscovery`
(App.tsx) строит `BackendInstancesProvider` по baseUrl сессии и токену
(services/torrserverDiscovery.ts), список источников и выбор активного
отрисовывает `TorrServerSection` в настройках (SettingsScreen.tsx).

## Верификация (spike 2026-12-25, ADR-033)

- Windows-хост: TorrServer MatriX.152 анонсировал `_torrserver._tcp`; мост
  нашёл все анонсированные IPv4; endpoint отдал метаданные и /echo-статусы.
- webOS 4: CDP-fetch из iframe-рантайма приложения с session token - 200 +
  полный список.
- Негатив: флаг off - 404, мост-горутин не стартует.
- Firewall: системное правило «mDNS (UDP-In)» (Inbound Allow) покрывает
  UDP 5353; outbound разрешён по умолчанию; кастомные правила не нужны.