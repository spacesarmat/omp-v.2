# Mobile Parsers Search Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Поиск раздач через Ulov/Jackett (реестр из omp-billing) в mobile-приложении, сортировка по сидам/пирам/дате/размеру, handoff magnet в выбранный HTTP-инстанс TorrServer.

**Architecture:** Stateless search-сервис (`parsersSearch.ts`) поверх существующего billing-клиента: реестр → параллельные GET к enabled-парсерам (Jackett-совместимый `/api/v2.0/indexers/all/results`) → нормализация в `TorrentResult` → клиентская сортировка. Handoff - новый тонкий сервис поверх конструкции `pingSource` (credentials + fingerprint trust + мобильный транспорт), `addTorrent({link})`. UI - секция поиска в TorrServerScreen (state-driven, паттерн inline-формы).

**Tech Stack:** React Native + TypeScript (apps/mobile), vitest (node env), существующий `@omp/torrserver` клиент.

**Spec:** `docs/superpowers/specs/2026-12-28-mobile-parsers-search-design.md`

## Global Constraints

- Один адаптер: Jackett-Results формат для обоих парсеров (Ulov отдаёт его же; endpoint уже в nginx-allowlist - infra НЕ трогаем).
- URL запроса = `parser.publicBaseUrl + '/api/v2.0/indexers/all/results?query=' + encodeURIComponent(q)` - generated-ссылки парсеров НЕ доверяем.
- Только `enabled === true` парсеры; параллельные запросы; per-parser таймаут 20s (AbortController); partial success допустим.
- Fail-safe конвенция billing.ts: никогда не бросать из UI-слоя; логи - только фиксированные теги, никогда bodies.
- Handoff: только HTTP-инстансы (решение владельца Q1=A); транспорт = конструкция pingSource + 401 → `auth_failed` (Q2=A).
- i18n: каждый новый ключ в ru И en (parity-тест в i18n.test.ts автоматический).
- Не добавлять зависимости; не ослаблять проверки; UTF-8.

## Review Focus

- Пустой `Results` (Jackett без indexers) → пустой список + «ничего не найдено», не ошибка (тест Task 1: normalize empty).
- Один парсер упал/затаймаутился → показать остальные + `failedParsers` (тест Task 1: partial failure).
- Missing fields в Results (нет Seeders/Peers/PublicationDate) → опциональные поля null; сортировка null-helpers всегда в конец (тест Task 1: sort with nulls).
- Результат без magnet → кнопка «Скачать» для строки disabled (поле `canDownload` в TorrentResult; тест Task 1).
- Пустой/пробельный запрос → запрос не отправляется (UI guard; тест Task 3 через exported pure-guard).
- 401 при handoff → `auth_failed` outcome (UI открывает AuthModal - существующий паттерн; тест Task 2).

---

### Task 1: parsersSearch service (реестр → запросы → нормализация → сортировка)

**Files:**
- Create: `apps/mobile/src/services/parsersSearch.ts`
- Test: `apps/mobile/src/services/parsersSearch.test.ts`

**Interfaces:**
- Consumes: `ParserEntry` из `./billing` (id, kind, name, publicBaseUrl, enabled, status).
- Produces (Task 3 использует):
  - `interface TorrentResult { id: string; parserId: string; parserName: string; title: string; magnet: string | null; canDownload: boolean; sizeBytes: number | null; sizeLabel: string | null; seeds: number | null; peers: number | null; date: string | null; indexer: string | null }`
  - `interface SearchOutcome { results: TorrentResult[]; failedParsers: string[] }`
  - `type SortKey = 'seeds' | 'peers' | 'date' | 'size'`; `type SortDir = 'asc' | 'desc'`
  - `sortResults(results: TorrentResult[], key: SortKey, dir: SortDir): TorrentResult[]` (nulls всегда в конец; default-поведение dir='desc' для date/seeds вызывается из UI)
  - `searchParsers(opts: { query: string; parsers: ParserEntry[]; fetchFn?: typeof fetch; timeoutMs?: number }): Promise<SearchOutcome>`
  - `isBlankQuery(q: string): boolean` (exported pure-guard для UI)

- [ ] **Step 1: Write failing tests** (`parsersSearch.test.ts`, fetchFn seam как в billing.test.ts):
  - normalize: полный Jackett-результат `{Title, Link, Details, Size, Seeders, Peers, PublicationDate, Indexer}` → все поля; `Link` без magnet (`http://...torrent`) → `magnet: null, canDownload: false`.
  - normalize empty `{"Results":[]}` → `[]` (не ошибка).
  - normalize missing optional fields (нет Seeders/PublicationDate) → null-поля, запись живёт.
  - partial failure: один fetch throws / один не-2xx → `failedParsers: ['<id>']`, остальные results на месте.
  - timeout: fetch вешится → AbortController срабатывает → parser в failedParsers (использовать фейковый fetch, уважающий signal).
  - sort: seeds desc; date desc с null-в-конец; size asc; dir flip.
  - `isBlankQuery('')/('  ') → true`, `('x') → false`.
- [ ] **Step 2: Run tests - FAIL** (`npx vitest run src/services/parsersSearch.test.ts` из apps/mobile).
- [ ] **Step 3: Implement** `parsersSearch.ts`: `searchParsers` - filter enabled → `Promise.allSettled` per parser: GET `${publicBaseUrl}/api/v2.0/indexers/all/results?query=${encodeURIComponent(query)}` (+ `Accept: application/json`), AbortController 20s default; парсинг `body.Results` array; normalizeRecord(r): title = `r.Title` string non-empty else skip entry; magnet = `r.Link` startsWith `magnet:`; sizeBytes = finite number | null; seeds/peers = finite number | null; date = `r.PublicationDate` string | null; indexer = `r.Indexer`; id = `${parserId}:${indexer ?? ''}:${hash-ish suffix of magnet or title}`; canDownload = magnet !== null. Любая ошибка парсера → failedParsers.push(id) + console.warn фикс-тег `[omp] parser search failed: <id> <errorTag>` (без body). Возврат `{results, failedParsers}`. `sortResults` - чистая функция, comparator по ключу, nulls всегда в конец (независимо от dir).
- [ ] **Step 4: Run tests - PASS**; `npx tsc --noEmit`; eslint на файл.
- [ ] **Step 5: Commit** - `feat(mobile): parsers search service (registry → Jackett results → sort)`.

### Task 2: torrentHandoff service (addTorrent через trust-flow конструкцию)

**Files:**
- Create: `apps/mobile/src/services/torrentHandoff.ts`
- Test: `apps/mobile/src/services/torrentHandoff.test.ts`

**Interfaces:**
- Consumes: `TrustFlowInput {storage, secrets, platform}` из `./torrserverTrustFlow`; `findSource`, `getBasicCredentials`, `getTlsFingerprint` из `./torrserverCredentials`; `TorrServerApiClient`, `TorrServerAuthError`, `HttpTransport`, `FingerprintTrustStore`, `MemoryFingerprintTrustStore` из `@omp/torrserver`.
- Produces (Task 3 использует):
  - `type HandoffOutcome = { status: 'added'; info: unknown } | { status: 'failed'; message: string } | { status: 'auth_failed' } | { status: 'no_source' }`
  - `addMagnetToSource(input: TrustFlowInput, sourceId: string, magnet: string, clientFactory?: (opts: { baseUrl: string; transport: HttpTransport; credentials: BasicCredentials | null; trust: FingerprintTrustStore }) => { addTorrent(link: string): Promise<unknown> }): Promise<HandoffOutcome>`

- [ ] **Step 1: Write failing tests** (fake clientFactory + fake storage/secrets как в trustFlow-тестах):
  - happy path: findSource найден → credentials/trust выстроены → factory.addTorrent вызван с magnet → `added`.
  - неизвестный sourceId → `no_source` (factory не вызван).
  - factory.addTorrent бросает `TorrServerAuthError` → `auth_failed`.
  - бросает обычную Error → `failed` с message.
  - пустой magnet → `failed` (не Network-вызов).
- [ ] **Step 2: Run tests - FAIL.**
- [ ] **Step 3: Implement** - повторить конструкцию pingSource (findSource → getBasicCredentials → MemoryFingerprintTrustStore + getTlsFingerprint seed → `platform.createTransport(trust)`); `client.addTorrent({ link: magnet })` через factory (default factory: `new TorrServerApiClient(opts)` → вызов `addTorrent({link})`); TorrServerAuthError → auth_failed. Логи - только теги.
- [ ] **Step 4: Run tests - PASS**; tsc/eslint.
- [ ] **Step 5: Commit** - `feat(mobile): torrent handoff service (trust-flow addTorrent)`.

### Task 3: UI - секция поиска в TorrServerScreen + i18n

**Files:**
- Modify: `apps/mobile/src/ui/TorrServerScreen.tsx` (секция по паттерну inline-формы; props через существующий wiring-поток)
- Modify: `apps/mobile/src/i18n/catalog.ts` (+ключи ru/en)
- Test: `apps/mobile/src/i18n/i18n.test.ts` (parity автоматический - новых ключей достаточно)

**Interfaces:**
- Consumes: `searchParsers`, `sortResults`, `SortKey`, `TorrentResult`, `isBlankQuery` (Task 1); `addMagnetToSource`, `HandoffOutcome` (Task 2); `wiring.billing.getParsers()`; discovery store - текущий selected sourceId (существующий state экрана).
- Produces: - (конечный UI).

- [ ] **Step 1: i18n keys** (ru/en): `torrserver.search.title` («Поиск раздач»/«Torrent search»), `torrserver.search.placeholder` («Название раздачи»/«Torrent name»), `torrserver.search.submit` («Искать»/«Search»), `torrserver.search.empty` («Ничего не найдено»/«Nothing found»), `torrserver.search.partial` («Часть парсеров недоступна»/«Some parsers unavailable»), `torrserver.search.download` («Скачать»/«Download»), `torrserver.search.noSource` («Выберите сервер TorrServer»/«Select a TorrServer server»), `torrserver.search.sort.seeds|peers|date|size` (4 ключа).
- [ ] **Step 2: Run i18n.test.ts - FAIL** (parity/keys) → **Step 3: UI**: state-driven секция (паттерн edit-формы): кнопка «Поиск раздач» открывает; OmpInput запрос + кнопка «Искать» (guard `isBlankQuery` - disabled/без запроса); results: заголовок sort-chips (4 кнопки, toggle dir); строки: title, parserName/indexer badge, sizeLabel, `seeds/peers`, дата; «Скачать» disabled при `!canDownload`; press → `addMagnetToSource(trustInput, selectedSourceId, magnet)`: `no_source` → текст noSource; `auth_failed` → существующий AuthModal-паттерн экрана; `added` → inline success-текст; `failed` → inline error. Поиск: `getParsers()` → filter enabled → `searchParsers`; `failedParsers.length>0` → partial-текст. Busy-состояния через существующий паттерн (manualError/editError аналогии).
- [ ] **Step 4: Run** `npx vitest run` (весь apps/mobile), `npx tsc --noEmit`, eslint на изменённые - PASS.
- [ ] **Step 5: Commit** - `feat(mobile): parsers search UI in TorrServer screen`.

### Task 4: Docs + device smoke

**Files:**
- Modify: `docs/knowledge/12-Development/Code Map.md` (+parsersSearch/torrentHandoff/секция UI)
- Modify: `docs/knowledge/07-Integrations/Parsers Ulov and Jackett.md` (+mobile search consumer, endpoint usage)

- [ ] **Step 1: docs** - секция «Mobile search consumer» в 07-Integrations (endpoint, allowlist уже покрывает) + Code Map строки.
- [ ] **Step 2: Commit docs** - `docs(knowledge): mobile parsers search`.
- [ ] **Step 3: Device smoke S21** (Wi-Fi adb 192.168.1.218:5555, Metro :8081, evidence dumps в .superpowers/sdd/): открыть секцию → реальный запрос (Ulov; Jackett пуст - ожидаемо, indexers не настроены) → сортировка → «Скачать» в выбранный инстанс TorrServer (:5665 ZimaOS) → addTorrent статус. Записать факт честно (пустые Results - known-state, не блокировка).

---

## Self-review notes

- Spec §3 контракты → Task 1; §4 handoff-решения → Task 2/3; §5 builder-детали → внутри задач; §6 проверки → Tasks 1-4. Review Focus все 6 строк привязаны к тестам Task 1/2/3.