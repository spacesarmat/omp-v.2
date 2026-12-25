# LAN plaintext transport (backendConfig RFC1918) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `backendConfig` принимает `http://` для RFC1918 приватных IPv4-хостов (плюс текущий loopback), чтобы packaged TV-клиент мог указать self-hosted omp-server в домашней LAN.

**Architecture:** одно изменение валидации в `apps/client/src/config/backendConfig.ts` (новый хелпер `isPrivateLanHost` + расширение ветки http в `isValidBaseUrl`), тесты-матрица в существующем `backendConfig.test.ts`, решение фиксируется ADR-032.

**Tech Stack:** TypeScript (Chromium 53 baseline), vitest.

**Spec:** `docs/superpowers/specs/2026-12-25-lan-backend-transport-design.md` (утверждён владельцем, «Вариант A»).

## Global Constraints

- Chromium 53: в production-коде нет optional chaining / nullish coalescing / object spread (guard-тест сканирует исходники).
- Никаких новых зависимостей.
- Правило симметрично всем платформам; `?platform=` НЕ используется.
- https:// поведение не меняется; http для публичных хостов и имён хостов (не IP) остаётся запрещён.
- UTF-8, CRLF/LF не менять; commit/push/merge — только по разрешению владельца (merge PR — по «мержи»).
- TorrServer-транспорт не модифицируется.

## Review Focus

- Публичный http-хост (например `http://8.8.8.8`) должен оставаться отклонённым — тест в Task 2 (accept/reject матрица).
- Имя хоста `http://mypc` не должно проходить как «приватное» (DNS-догадки запрещены) — тест в Task 2.
- `172.16.0.0/12` границы: 172.15.255.255 → reject, 172.16.0.0 → accept, 172.31.255.255 → accept, 172.32.0.0 → reject — тесты в Task 2.
- Октеты не в диапазоне 0..255 (например `192.168.1.256`, `300.1.1.1`) → reject — тест в Task 2.
- Сохранённое ранее значение валидируется тем же правилом (`readPersistedBaseUrl` → invalid сбрасывается) — тест в Task 2.

---

### Task 1: ADR-032 (решение, до кода)

**Files:**
- Create: `docs/knowledge/11-ADR/ADR-032 LAN Plaintext Transport for Self-Hosted Backend.md`

**Interfaces:**
- Produces: ADR-032, на который ссылается комментарий `backendConfig.ts` (Task 2).

- [ ] **Step 1: Написать ADR по шаблону существующих ADR (короткая форма ADR-021/031: Контекст / Решение / Альтернативы / Последствия / Related)**

Содержание: контекст (self-host omp-server, TV-first платформа, текущий loopback-only http-правило, противоречие комментария в коде), решение (http разрешён для RFC1918 IPv4 + loopback; https без изменений; имена хостов и публичные хосты — запрещены), альтернативы (B TLS/self-signed — не работает на webOS chromium; C same-origin раздача — не решает packaged app), последствия (JWT в cleartext внутри домашней LAN — принятый риск; SSRF-поверхность не расширяется — валидация на клиенте), related (TorrServer «http credentials loopback-only» — отдельное решение; Security Principles «HTTPS для внешних» — LAN не external).

- [ ] **Step 2: Проверить кодировку/окончания файла (UTF-8, стиль соседних ADR — CRLF), коммит НЕ делать (пойдёт вместе с кодом в Task 3)**

Проверка: файл читается, структура как у соседних ADR.

### Task 2: Тесты-матрица (красная фаза)

**Files:**
- Modify: `apps/client/src/config/backendConfig.test.ts` (новый describe-блок `LAN http exception (ADR-032)`)

**Interfaces:**
- Consumes: `createBackendConfig({ storage })` (существующий контракт тестов файла) и `isValidBaseUrl` поведение через публичный API `setBaseUrl()` (возвращаемое значение boolean).
- Produces: тесты, которые Task 3 делает зелёными.

- [ ] **Step 1: Написать тесты (все через `setBaseUrl` публичного контракта)**

Кейсы (каждый — отдельный `it`):
1. принимает `http://192.168.1.121:8080`, `http://10.0.0.5`, `http://172.16.0.0`, `http://172.31.255.255` (accept-матрица RFC1918 + loopback `http://127.0.0.1` как раньше);
2. отклоняет `http://8.8.8.8`, `http://example.com`, `http://mypc` (публичные/имена);
3. границы 172.16/12: `http://172.15.255.255` reject, `http://172.32.0.0` reject;
4. битые октеты: `http://192.168.1.256`, `http://300.1.1.1`, `http://192.168.1` (3 октета) — reject;
5. persisted-значение `{"baseUrl":"http://192.168.1.121:8080"}` читается из storage и остаётся в `get().baseUrl`; persisted `{"baseUrl":"http://8.8.8.8"}` — сбрасывается в '';
6. регресс: `http://localhost:8080` accept, `https://example.com` accept, `https://` + query (`?`) / fragment (`#`) reject, пустая строка accept (same-origin) — прежние поведения не сломаны.

- [ ] **Step 2: Прогнать тесты — красная фаза**

Run: `pnpm --dir apps/client exec vitest run src/config/backendConfig.test.ts`
Expected: FAIL — новые кейсы RFC1918 accept падают (сегодня rejected), остальные зелёные.

### Task 3: Реализация (зелёная фаза) + ADR-коммит

**Files:**
- Modify: `apps/client/src/config/backendConfig.ts` (хелпер + ветка http в `isValidBaseUrl`, комментарий-заголовок)
- Test: `apps/client/src/config/backendConfig.test.ts`
- Includes: `docs/knowledge/11-ADR/ADR-032 LAN Plaintext Transport for Self-Hosted Backend.md` (из Task 1)

**Interfaces:**
- Consumes: `extractHost(value)` (существующий, строки 34–59) — уже возвращает host или undefined.
- Produces: `isPrivateLanHost(host: string): boolean` (module-private); обновлённое правило в `isValidBaseUrl`.

- [ ] **Step 1: Реализовать `isPrivateLanHost`**

Подход: расщепить host на октеты по `.` (String.split, точный 4 части), каждая часть — непустая, только цифры (`/^\d{1,3}$/`-проверка через посимвольную проверку или regex), `Number` в 0..255; диапазоны: `10.*`, `192.168.*`, `172.16..31` (второй октет 16..31). IPv6/имена → false.

- [ ] **Step 2: Расширить `isValidBaseUrl`**

Ветка `http://`: `return isLoopbackHost(host) || isPrivateLanHost(host);` (вместо текущего `return isLoopbackHost(host);`). Ветка `https://` не меняется.

- [ ] **Step 3: Обновить комментарий-заголовок (строки 26–31)**

Новое правило + ссылка на ADR-032; убрать фразу «matches the TorrServer transport rule» (правило TorrServer не меняется и теперь отличается — отметить это явно).

- [ ] **Step 4: Прогнать тесты — зелёная фаза**

Run: `pnpm --dir apps/client exec vitest run src/config/backendConfig.test.ts`
Expected: PASS (все, включая регресс-блок).

- [ ] **Step 5: Полная батарея**

Run: `pnpm test && pnpm typecheck && pnpm lint && pnpm build`
Expected: все EXIT=0 (guard chromium53 не задет — публичного `globalThis`/новых API нет; dist-скан чистый).

- [ ] **Step 6: Коммит**

```bash
git checkout -b feat/lan-backend-transport
git add apps/client/src/config/backendConfig.ts apps/client/src/config/backendConfig.test.ts "docs/knowledge/11-ADR/ADR-032 LAN Plaintext Transport for Self-Hosted Backend.md" docs/superpowers/specs/2026-12-25-lan-backend-transport-design.md docs/superpowers/plans/2026-12-25-lan-backend-transport.md
git commit -m "feat(client): allow plaintext http for RFC1918 private-LAN backends (ADR-032)"
```

### Task 4: PR и ревью-цикл

**Files:** — (GitHub операции)

- [ ] **Step 1: Push + `gh pr create`** (описание: мотив TV E2E, ADR-032, матрица тестов; base main).
- [ ] **Step 2: Дождаться CI + CodeRabbit/Greptile; каждый finding — verify → fix → reply в тред** (политика ревью).
- [ ] **Step 3: Merge только по явному разрешению владельца; verify: `gh pr view` state=MERGED + git log parents + `git ls-remote` = локальный HEAD.**

### Task 5 (после merge): Живой TV E2E с LAN-бэкендом

**Files:** — (только операционные шаги; отдельный отчёт владельцу)

**CORS-предпосылка (final-review Important, ADR-032 Consequences):**
`omp-server` сейчас не отдаёт CORS-заголовки и не обрабатывает `OPTIONS`
preflight; xhr-запросы с `Content-Type: application/json` +
`Authorization` префлайтятся. До живого E2E владелец выбирает:
(a) CORS-суффикс на omp-server (backend-изменение — отдельный PR),
(b) same-origin прокси/раздача, (c) верифицированное исключение webOS.
Без одного из вариантов Step 3 упадёт на preflight ещё до валидации URL.

- [ ] **Step 1: Поднять omp-server на PC (локальный бэкенд + Postgres, как в UAT от 2026-12-23).**
- [ ] **Step 2: TV: hosted-запуск свежего dist; в поле «Адрес сервера» ввести `http://<PC-IP>:<порт>`; Сохранить; перезапуск app.**
- [ ] **Step 3: CDP-проверка: логин (email → код из лога DEV_EMAIL_PROVIDER), sync push/pull, скриншоты; проверить LAN-URL принят (это и есть тестируемое изменение).**
- [ ] **Step 4: Отчёт владельцу: что проверено на устройстве vs автоматически.**
