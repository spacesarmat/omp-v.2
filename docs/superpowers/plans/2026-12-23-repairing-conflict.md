# Re-pairing при device_account_conflict — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Конфликтное устройство получает клиентский re-pairing по ADR-021 (QR на TV + код, пуллинг, авто-registration) и companion-UI одобрения на desktop/mobile — бэкенд не изменяется.

**Architecture:** Новый `pairingClient.ts` (XHR, Chromium 53-safe, .then-цепочки) поверх существующих эндпоинтов; `qr.ts` — pure-TS QR-энкодер (byte mode, ECC L) — рендер серверного `qrPayload` в таблицу; экраны в SettingsScreen (конфликтная карточка → pairing-экран; companion-блок одобрения). Всё через существующий gate/registration контракт.

**Tech Stack:** TypeScript, Preact, vitest, fetch-аналог на XHR (как authClient), без новых зависимостей.

**Spec:** `docs/superpowers/specs/2026-12-23-repairing-conflict-design.md` (APPROVED).

## Global Constraints

- Chromium 53 baseline: без `?.`/`??`/async-await в app-коде (только `.then`); chromium53-api-guard должен остаться зелёным.
- Никаких новых npm-зависимостей.
- i18n: каждый новый ключ в ОБОИХ каталогах (ru/en) одним изменением.
- EOL: новые файлы LF/no-BOM; `SettingsScreen.tsx`/`catalog.ts`/`styles.css` — CRLF (измерять до/после).
- Бэкенд не изменяется. Devices-список/отзыв UI — вне среза.
- Пуллинг: интервал 1-2 с, bounded общий тайм-аут 5 мин, отмена.
- Секреты: `pollSecret`/`deviceToken` не логируются.

## Review Focus

1. **Пуллинг без завершения** — тайм-аут/отмена обязаны останавливать цикл; тест в Task 2 (pollHelper: expired/cancelled/timeout ветки).
2. **pollSecret утечка** — не попадает в логи/i18n-ошибки; тест Task 2 (сообщения без секрета).
3. **QR-энкодер корректность** — fixture: известная матрица (спека ISO 18004, version 1-L, payload "HELLO"); тест Task 1.
4. **Conflict-статус после неудачного re-pairing** — карточка возвращается в состояние конфликта; тест Task 3 (mock-ветка).
5. **Companion approve без профиля** — выбранный profileId обязателен (бэкенд 422); тест Task 4 (пустой профиль → кнопка disabled).

---

### Task 1: pairingClient (транспорт пейринга)

**Files:**
- Create: `apps/client/src/services/pairingClient.ts`
- Test: `apps/client/src/services/pairingClient.test.ts`

**Interfaces:**
- Consumes: `backendConfig` (`getBaseUrl()` — паттерн authClient), `XMLHttpRequest` (bare), `session.get().token` для preview/approve (Authorization: Bearer — как authClient).
- Produces:
  - `createPairingClient(deps: { baseUrl(): string; getToken(): string | null; xhrFactory(): XMLHttpRequest; now(): number }): PairingClient`
  - `PairingClient`:
    - `start(input: { deviceName: string; platform: string; appVersion?: string }): Promise<StartResult>`
    - `poll(pairingId: string, pollSecret: string): Promise<PollResult>` — ОДИН запрос (цикл отдельно)
    - `preview(userCode: string): Promise<PreviewResult | RejectedResult>` (Rejected = `{ status: 'rejected'; code: string }`)
    - `approve(pairingId: string, profileId: string): Promise<ApproveResult>`
    - `cancel(pairingId: string, pollSecret: string): Promise<void>`
    - `pollLoop(pairingId, pollSecret, opts: { intervalMs: 1500; timeoutMs: 300000; onTick?(): void; isCancelled(): boolean }): Promise<PollOutcome>` — `{ outcome: 'approved' | 'expired' | 'cancelled' | 'timeout' | 'cancelledByUser'; token?: string; accountId?: string; profileId?: string }`
  - Типы зеркалят бэкенд (handler.go 651-890): StartResult `{ pairingId, userCode, pollSecret, expiresAt, qrPayload }`; PollResult `{ status, deviceToken?, accountId?, profileId?, sourceUrl? }`; ApproveResult `{ status, deviceId }`; preview 200 `{status:'rejected', code}` — НЕ reject.

- [ ] **Step 1: failing tests** — fake-XHR (паттерн: очередь запросов, программные ответы): start (200 body → парсинг; 400 `invalid_body` → reject с кодом), poll (header `X-Pairing-Secret` прислан; 200 pending/approved → парсинг; 404 → reject `pairing_not_found`), pollLoop (approved → стоп; expired → стоп; timeoutMs → `timeout`; isCancelled → `cancelledByUser`; интервал соблюдён), preview (200 preview → PreviewResult; 200 rejected → RejectedResult без throw), approve (409/422/410 → reject с wire-кодом), cancel (204 → resolve). Секрет/токены не появляются в сообщениях ошибок.
- [ ] **Step 2:** run — RED.
- [ ] **Step 3:** реализация — один private `request(method, path, opts)` на XHR (JSON; Authorization при токене; `Cache-Control: no-store` не нужен — POST; парсинг JSON; ошибки: `{ status, wireCode }`), публичные методы поверх; pollLoop — `.then`-цикл c `setTimeout`, проверки до каждого следующего запроса.
- [ ] **Step 4:** run — GREEN.
- [ ] **Step 5:** commit `feat(client): pairing transport (start/poll/preview/approve/cancel over XHR)`.

### Task 2: QR-энкодер (spike с fallback)

**Files:**
- Create: `apps/client/src/services/qr.ts`
- Test: `apps/client/src/services/qr.test.ts`

**Interfaces:**
- Produces: `createQrMatrix(payload: string, opts?: { ecc?: 'L' }): { size: number; get(r: number, c: number): boolean }` — byte mode, ECC L, auto version 1-10 (покрывает `omp://pair?...` ~100-120 байт).
- Спайк-гейт: реализация ≤ ~250 строк. Если превышает — STOP, report, fallback: TV-экран показывает только userCode (Task 3 ветка `qrAvailable=false`); решение НЕ блокирует Task 3+.

- [ ] **Step 1: failing tests** — фикстуры ISO/IEC 18004: (a) payload 'HELLO WORLD' → size 21 (v1-L влезает 17 байт — НЕТ, 11 байт ✓ v1), finder-паттерны в трёх углах (чёрные 7×7), timing-строки чередуются, тихая зона не входит в матрицу; (b) длинный payload 100 байт → size ≥ 25 (v2+); (c) детерминизм: два вызова — идентичные матрицы; (d) неизменяемость: payload не мутируется.
- [ ] **Step 2:** run — RED.
- [ ] **Step 3:** реализация по ISO 18004: byte-mode сегментация, Reed-Solomon ECC (GF(256), L), placement, маски (выбор по penalty, v1-L допустим фикс mask 0 при документировании), format/version info.
- [ ] **Step 4:** run — GREEN.
- [ ] **Step 5:** commit `feat(client): minimal QR encoder (byte mode, ECC L) for pairing`.

### Task 3: TV re-pairing UI (Settings conflict card)

**Files:**
- Modify: `apps/client/src/components/SettingsScreen.tsx` (конфликтная карточка: кнопка «Перепривязать» → pairing-экран; состояние: `pairingState: 'idle' | 'starting' | 'waiting' | 'expired' | 'done' | 'error'`)
- Modify: `apps/client/src/i18n/catalog.ts` (ключи: `settings.pairing.*` — кнопка, заголовок, подсказки, статусы, «Код истёк», «Отмена», «Готово», «Отменено», ошибки — ru/en одним изменением)
- Modify: `apps/client/src/styles/styles.css` (`.omp-pairing__qr table`, `.omp-pairing__code`, layout)
- Modify: `apps/client/src/navigation/form-focus.ts` — НЕТ (formControls() в SettingsScreen уже динамический — новые кнопки/поля попадают через query)

**Interfaces:**
- Consumes: `createPairingClient` (Task 1), `createQrMatrix` (Task 2), `props.services` (ensureDeviceRegistered), `props.formFocus` (existing), `props.translate`.
- Produces: pairing-экран в Settings (маршрут остаётся settings).

- [ ] **Step 1:** i18n ключи (ru/en одним изменением; паритет-тест зелёный).
- [ ] **Step 2:** разметка конфликтной карточки: при `regStatus === 'conflict'` кнопка «Перепривязать устройство»; новый блок pairing-экрана (QR-таблица из `createQrMatrix(start.qrPayload)`; userCode текстом; статусы; «Отмена»; при expired — «Обновить» = новый start).
- [ ] **Step 3:** состояние: start → `pollLoop` (pollSecret из start; отмена — локальный флаг + `cancel`); on approved → `props.services.ensureDeviceRegistered()` (registration 200 → sync стартует существующим gate) → статус «Готово»; on cancelledByUser/cancel → назад в карточку конфликта; on expired → экран «Код истёк» + «Обновить»; ошибки → статус-линия (без секретов).
- [ ] **Step 4:** formControls() — новые интерактивные элементы включены в scope (проверка: d-pad доходит).
- [ ] **Step 5:** CSS (таблица QR — ячейки 4-6 px; код крупно; кнопки — существующие классы).
- [ ] **Step 6:** typecheck + lint + build + клиентские тесты (все зелёные; chromium53-api-guard зелёный).
- [ ] **Step 7:** commit `feat(client): TV re-pairing UI (QR + poll + auto-registration)`.

### Task 4: Companion-UI одобрения (desktop/mobile)

**Files:**
- Modify: `apps/client/src/components/SettingsScreen.tsx` (блок «Входящий запрос пейринга», виден только на desktop/mobile + залогиненным)
- Modify: `apps/client/src/i18n/catalog.ts` (ключи блока)
- Modify: `apps/client/src/styles/styles.css` (мелочи при необходимости)

**Interfaces:**
- Consumes: `preview(userCode)` → PreviewResult | Rejected; approving-аккаунта профили через НОВЫЙ helper:
  - Create: `apps/client/src/services/profilesList.ts`
  - Produces: `listActiveProfiles(accountId: string, deps?: { storeFactory?: ... }): Promise<Array<{ profileId: string; name: string }>>` — инкапсулирует open/list/close `UserDataStore` (те же инъекции randomId/uuidProvider из `session/csprng`, что в userDataSync.ts:139-147; тест — на инъектированном фейковом store, не fake-indexeddb).
- Produces: блок с полем userCode, preview-данными (deviceName/platform/expiresAt), дропдаун профилей (дефолт — активный), кнопки «Одобрить»/«Отклонить» (approve требует profileId — бэкенд 422 без него).

- [ ] **Step 1:** failing test `profilesList.test.ts` — listActiveProfiles: fake-indexeddb НЕ используем (owner decision); тест на seam-уровне: фабрика инъецируется (опциональный параметр `deps?: { storeFactory }`), в тесте — фейковый store-объект; assert: open → list → close; ошибка list → reject без утечки соединения.
- [ ] **Step 2:** RED → реализация → GREEN.
- [ ] **Step 3:** i18n ключи блока (ru/en, паритет).
- [ ] **Step 4:** разметка: userCode input (маска цифр), «Показать устройство» → preview → имя/платформа/истечение; дропдаун профилей (listActiveProfiles; дефолт — активный); «Одобрить» disabled без профиля; «Отклонить» (cancel с pairingId из preview). Ошибки: rejected-коды маппятся в тексты (pairing_code_invalid/pairing_not_pending).
- [ ] **Step 5:** formControls() включает новые элементы; CSS.
- [ ] **Step 6:** typecheck + lint + build + тесты.
- [ ] **Step 7:** commit `feat(client): companion pairing approval UI (preview + approve/cancel)`.

### Task 5: интеграционная верификация + PR

- [ ] **Step 1:** полная батарея: `pnpm test` / `typecheck` / `lint` / `build` EXIT=0; dist-сканы (BigInt 0, chromium53-api-guard 0, `.finally` 0).
- [ ] **Step 2:** EOL/BOM всех тронутых файлов (новые LF/no-BOM; CRLF-файлы без изменений), `git diff --check`.
- [ ] **Step 3:** интеграционный прогон с реальным бэкендом (по образцу UAT): (a) аккаунт A логин → devices → конфликт для B (прямой вызов register с device-id A из-под B-сессии — либо UI-путь); (b) B: Settings → «Перепривязать» → QR/код; (c) A (desktop): companion → код → preview → Одобрить; (d) B: poll approved → registration 200 → sync стартует; (e) cancel-ветка; (f) TTL-ветка (ожидание истечения); (g) revoke A не требуется (контракт D3.2).
- [ ] **Step 4:** commit (если остались изменения) `chore(client): re-pairing integration verification`; PR `feat(client): re-pairing on device_account_conflict (ADR-021)` в main; ревью-цикл (CodeRabbit/Greptile — все находки любой severity); merge по явному разрешению владельца.

## Review Focus (повтор — каждый пункт закреплён тестом выше)

1. Пуллинг termination → Task 1 pollLoop-тесты.
2. pollSecret/токен в ошибках → Task 1 тест «сообщения без секрета».
3. QR-матрица → Task 1? — Task 2 фикстуры ISO 18004.
4. Conflict-статус после неудачи → Task 3 (статусная машина).
5. Approve без профиля → Task 4 (disabled кнопка).
