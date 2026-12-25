# LAN-транспорт до self-hosted бэкенда — короткий дизайн (вариант A)

Дата: 2026-12-25 · Владелец утвердил подход A («Вариант А»)

## Intent / почему
omp-server — self-host бинарь (пользователь запускает дома); TV (webOS 4+) —
первоклассная платформа. Сегодня `backendConfig` принимает `http://` только для
loopback, https — для любых хостов. TV не может указать `http://192.168.1.x:порт`
→ продуктовый TV-сценарий заблокирован. Собственный комментарий кода признаёт:
«LAN TV backend over http is the expected dev setup» — правило и комментарий
противоречат друг другу. Решение владельца: http-исключение для приватных
диапазонов.

## Goals
- `http://` принимается для: loopback (как сейчас) + RFC1918 приватные IPv4
  (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16).
- https:// — без изменений (любой хост). Сохранённые значения валидируются тем
  же правилом. Правило симметрично для всех платформ (desktop/mobile/TV).
- Точные ошибки/UX не меняются: невалидный URL по-прежнему просто не принимается
  (setBaseUrl → false).

## Non-goals
- TorrServer-транспорт (его «http credentials loopback-only» правило) — не
  трогаем; отмечено в ADR как related, отдельное решение.
- TLS/self-signed на бэкенде, mDNS-имена (`.local`), backend-изменения.

## Anti-goals
- http для публичных хостов остаётся запрещён.
- Имена хостов (не IP), например `mypc`, НЕ разрешаются — только dotted-quad
  IPv4 в приватных диапазонах (никаких DNS-догадок о приватности).

## Constraints
- Chromium 53: код валидатора — без optional chaining/spread (уже так).
- Секреты (Bearer JWT) в cleartext внутри домашней LAN — принятый риск,
  фиксируется ADR-032 (LAN ≠ «внешние соединения» из Security Principles).
- Валидация применяется и при setBaseUrl, и к ранее сохранённым значениям
  (readPersistedBaseUrl) — существующее поведение сохраняется.

## Design
`apps/client/src/config/backendConfig.ts`:
1. Новый хелпер `isPrivateLanHost(host): boolean` — парсинг dotted-quad IPv4
   (4 октета, 0..255), проверка диапазонов RFC1918. Прочие строки (имена,
   IPv6) → false.
2. `isValidBaseUrl` для http: loopback ИЛИ приватный LAN; https: без изменений.
3. Комментарий-заголовок переписан под новое правило (со ссылкой на ADR-032).

Тесты (`backendConfig.test.ts`): матрица accept/reject (192.168.x, 10.x,
172.16–31.x ↔ 8.8.8.8, example.com, `mypc`, 172.32.x вне диапазона, публичный
http https-ок), persisted-значение по новому правилу, сохранение прежних
поведений (https loopback, пустая строка, query/fragment reject).

Документация: `docs/knowledge/11-ADR/ADR-032 LAN Plaintext Transport for Self-Hosted Backend.md`
(контекст, решение, альтернативы B/C, последствия, related: TorrServer-правило).
Код-комментарий backendConfig.ts ссылается на ADR.

## Что остаётся исполнителю
Порядок: ADR → код+тесты (TDD: сначала матрица-тесты) → батарея
(test/typecheck/lint/build) → PR → ревью-цикл (CodeRabbit/Greptile) → merge
по разрешению владельца. Проверка на TV (полный E2E: логин/sync с LAN-бэкендом)
— следующий шаг после merge.
