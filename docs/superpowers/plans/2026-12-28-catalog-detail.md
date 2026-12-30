# Карточка материала каталога - Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Тап по карточке в «Каталог» открывает полноэкранное описание (TMDB-стиль) с кнопкой «Смотреть»: поиск раздач через парсеры и handoff магнита в активный TorrServer.

**Architecture:** State-навигация без библиотек: CatalogScreen держит `detailChip`, рендерит `CatalogDetailScreen` поверх себя; зависимости (billing/storage/secrets/discovery) пробрасываются пропсами из App через HomeScreen. Переиспользуются готовые `parsersSearch.ts` и `torrentHandoff.ts`; apps/client core не трогаем.

**Tech Stack:** React Native 0.89, React 19.3, TypeScript 5.9 (strict + noUncheckedIndexedAccess), vitest.

**Spec:** `docs/superpowers/specs/2026-12-28-catalog-detail-design.md`

## Global Constraints

- apps/client core не менять (решение владельца 2026-12-25); id брать из `Chip.key` формата `kind:id`.
- Новые зависимости запрещены; русский текст хардкодом (паттерн CatalogScreen).
- `parsersSearch`/`torrentHandoff` использовать как есть (не править).
- Стиль кода репо: comments-with-why, чистые хелперы отдельно от UI, noUncheckedIndexedAccess-safe.
- Commit/push - только с явного разрешения владельца (owner rule); в этом плане один финальный commit, gated.

## Review Focus

1. `Chip.key` без `:` или с нечисловым id → окно не открывается, без падения (`chipRefFromKey` → null, no-op) - тест Task 1.
2. Сбой загрузки деталей (сеть/404) → error-состояние с «Повторить», не белый экран - тест Task 1 (reject) + UI Task 3.
3. Пустые overview/жанры/каст/постер → плейсхолдеры, без падения - тест Task 1 (mapDetailInfo на голом объекте).
4. Реестр парсеров null / нет parsers → понятное сообщение, не dead-end - тест Task 2 + UI Task 3.
5. Результат без магнита → строка disabled; outcomes auth_failed/no_source/failed → сообщения - тест Task 2.
6. Аппаратная «Назад» закрывает только окно деталей (регистрация при маунте, снятие при анмаунте) - UI Task 3, device smoke Task 5.

---

### Task 1: tmdb-details - чистые хелперы + fetch

**Files:**
- Create: `apps/mobile/src/data/tmdb-details.ts`
- Test: `apps/mobile/src/data/tmdb-details.test.ts`

**Interfaces:**
- Consumes: `TmdbClient.get(path, params?)` (apps/client/src/tmdb/client.ts:295), `MediaKind` (catalog.ts:31), `TMDB_IMAGE_BASE` (client.ts:24, `https://image.tmdb.org/t/p/w342`).
- Produces (Task 3 использует): `interface DetailCastMember { name: string; photo: string | null; character: string | null }`; `interface MediaDetail { kind: MediaKind; id: number; title: string; originalTitle: string; year: string; date: string; rating: string; voteCount: number; genres: string[]; overview: string; runtime: string; seasons: string; poster: string | null; backdrop: string | null; cast: DetailCastMember[]; searchQuery: string }`; `chipRefFromKey(key: string): { kind: MediaKind; id: number } | null`; `detailImageUrl(path: string | null, size: 'w342' | 'w780'): string | null`; `mapDetailInfo(raw: unknown, kind: MediaKind, id: number): MediaDetail`; `fetchMediaDetail(client: TmdbClient, kind: MediaKind, id: number): Promise<MediaDetail>`.

- [ ] **Step 1: Write failing tests** `tmdb-details.test.ts`:
  - `chipRefFromKey('movie:550')` → `{kind:'movie', id:550}`; `'tv:12'` → `{kind:'tv', id:12}`; `'person:5'`, `'movie:abc'`, `'movie:'`, `'x:1:2'`, `''` → `null`.
  - `detailImageUrl('/abc.jpg','w780')` → `https://image.tmdb.org/t/p/w780/abc.jpg`; `null` → `null`.
  - `mapDetailInfo(golyiObъект, 'movie', 550)`: title=`title`, originalTitle=`original_title ?? title`, year из `release_date` (4 символа), date=`release_date ?? ''` raw, rating=`vote_count>0 ? vote_average.toFixed(1) : ''` (правило mapChip), genres из `genres[].name`, overview=`overview ?? ''`, runtime=`'147 мин'` при `runtime:147` и `''` иначе, seasons=`''` для movie, cast - первые 10 из `credits.cast` с name (строки без name пропускаются), photo через `detailImageUrl(profile_path,'w342')`, character=`character ?? null`, searchQuery=`original_title || title`; poster/backdrop через detailImageUrl.
  - TV-вариант: `runtime` из `episode_run_time[0]` → `'45 мин'`; `seasons` = `'Сезонов: 3 · Эпизодов: 24'` (omit-сегменты при отсутствии полей).
  - Пустой объект `{}` → дефолты без падения (title `'-'`, genres `[]`, cast `[]`, overview `''`).
  - `fetchMediaDetail` с fake client (`get: async () => ({page:1, results:[]})` + подмена через cast): path `/movie/550`, params `{append_to_response:'credits'}`; client reject → fetch reject.

- [ ] **Step 2: Run tests, expect FAIL**

Run: `pnpm --filter @omp/mobile exec vitest run src/data/tmdb-details.test.ts`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement `tmdb-details.ts`**

Чистые хелперы + `mapDetailInfo` с защитными гвардами (isRecord/nonEmptyString/finiteNumber - паттерн parsersSearch.ts). `fetchMediaDetail`: `client.get('/' + kind + '/' + id, { append_to_response: 'credits' }) as unknown` → `mapDetailInfo`. Титул fallback: `title ?? name ?? original_title ?? original_name ?? '-'` (паритет mapChip catalog.ts:151-156).

- [ ] **Step 4: Run tests, expect PASS** (same command).

---

### Task 2: detailWatch - сообщения outcomes

**Files:**
- Create: `apps/mobile/src/services/detailWatch.ts`
- Test: `apps/mobile/src/services/detailWatch.test.ts`

**Interfaces:**
- Consumes: `HandoffOutcome` (torrentHandoff.ts:48-54).
- Produces (Task 3 использует): `handoffOutcomeMessage(outcome: HandoffOutcome): string`.

- [ ] **Step 1: Write failing tests**: added → `'Добавлено в TorrServer'`; auth_failed → `'Нужна авторизация источника TorrServer'`; no_source → `'Нет активного TorrServer-источника'`; failed (с любым message) → `'Не удалось добавить раздачу'`.

- [ ] **Step 2: Run, expect FAIL** - `pnpm --filter @omp/mobile exec vitest run src/services/detailWatch.test.ts`.

- [ ] **Step 3: Implement** - switch по outcome.status; message из failed НЕ логируется/не показывается (ADR-023 hygiene: только фиксированные строки).

- [ ] **Step 4: Run, expect PASS.**

---

### Task 3: CatalogDetailScreen - UI

**Files:**
- Create: `apps/mobile/src/ui/CatalogDetailScreen.tsx`

**Interfaces:**
- Consumes: Task 1 (`fetchMediaDetail`, `MediaDetail`, `detailImageUrl`, `DetailCastMember`), Task 2 (`handoffOutcomeMessage`), `searchParsers`/`sortResults`/`defaultSortKey` (parsersSearch.ts:216,281,273), `addMagnetToSource` (torrentHandoff.ts:80), `createTrustFlowPlatform` (platform/trustFlowPlatform, dynamic import как App.tsx:347), `OmpButton` (components.tsx:17), tokens, `Chip`/`TmdbClient`.
- Produces (Task 4 использует): `export interface DetailDeps { billing: BillingClient | null; ensureStorage: () => Promise<StorageLike>; ensureSecrets: () => Promise<SecretStore>; discovery: MobileDiscovery | null }`; `export function CatalogDetailScreen(props: { chip: Chip; client: TmdbClient; deps: DetailDeps; onClose: () => void })`.

- [ ] **Step 1: Implement screen** (без юнит-тестов - репо-паттерн: UI не покрыт vitest; проверки typecheck + device smoke):
  - Маунт: `chipRefFromKey(chip.key)` → null → сразу `onClose()` (защита); иначе loading → `fetchMediaDetail` → ready/error(+«Повторить»).
  - Render: backdrop (w780) с fallback-блоком (паттерн posterBlock CatalogScreen.tsx:622-649, failed-URL set), title+originalTitle, year/date, rating (`'★ ' + rating` при rating !== ''), genres (через ' · '), overview, runtime/seasons, cast - горизонтальный ряд фото+имена (топ-10).
  - Кнопка «Смотреть» (OmpButton): watch-state machine `idle | searching | results | handingoff`; при нажатии: `deps.billing === null` → error `'Сервисы недоступны'`; `getParsers()` → null → `'Реестр парсеров недоступен'`; иначе `searchParsers({ query: detail.searchQuery, parsers })` → `sortResults(outcome.results, defaultSortKey(outcome.results), 'desc')` → results; при `outcome.results.length === 0` → `'Ничего не найдено'` + failedParsers-предупреждение.
  - Список раздач: Pressable-строки (title numberOfLines=2, sizeLabel/seeds/parserName); `magnet === null` → opacity 0.5, onPress no-op.
  - Тап по раздаче: `deps.discovery === null` → `'Нет активного TorrServer-источника'`; `getActive()` → `active?.sourceId` (undefined → то же сообщение); `ensureStorage/ensureSecrets` → `createTrustFlowPlatform(secrets)` → `addMagnetToSource({storage, secrets, platform}, sourceId, magnet)` → сообщение `handoffOutcomeMessage(outcome)`; pending-индикатор («Добавляю…»).
  - Шапка: «← Каталог» (onClose) + BackHandler (`useEffect`: addEventListener('backPress', () => { onClose(); return true; }) при маунте, removeEventListener при cleanup).
  - Стилизация: StyleSheet.create по токенам (colors/bg/surface/text/muted/accent, radius.md, fontSize) - паттерн CatalogScreen.

- [ ] **Step 2: Typecheck** - `pnpm --filter @omp/mobile typecheck`. Expected: 0 errors.

---

### Task 4: Wiring - CatalogScreen + HomeScreen + App

**Files:**
- Modify: `apps/mobile/src/ui/CatalogScreen.tsx` (props ~98; renderItem 651-692; render ~694+)
- Modify: `apps/mobile/src/ui/HomeScreen.tsx` (Props 16-19; `<CatalogScreen />` ~118)
- Modify: `apps/mobile/src/app/App.tsx` (`<HomeScreen onOpenTorrServer={...} />` ~463-465)

**Interfaces:**
- Consumes: `DetailDeps` + `CatalogDetailScreen` (Task 3).
- Produces: -

- [ ] **Step 1: CatalogScreen** - `interface CatalogProps { detailDeps: DetailDeps }`; props у компонента; state `detailChip: Chip | null`; в `renderItem` для `item.kind === 'chip'` во ВСЕХ grid-режимах обёртка `Pressable onPress={() => setDetailChip(item.chip)}` (people - без press); при `detailChip !== null && clientRef.current !== null` - оверлей `<View style={styles.detailOverlay}>` (position absolute, top/left/right/bottom 0, backgroundColor colors.bg) c `<CatalogDetailScreen chip={detailChip} client={clientRef.current} deps={detailDeps} onClose={() => setDetailChip(null)} />`.

- [ ] **Step 2: HomeScreen** - `Props.detailDeps: DetailDeps`; прокинуть в `<CatalogScreen detailDeps={detailDeps} />`.

- [ ] **Step 3: App** - `detailDeps={{ billing: wiring?.billing ?? null, ensureStorage, ensureSecrets, discovery: wiring?.discovery ?? null }}` в `<HomeScreen ... />`.

- [ ] **Step 4: Typecheck + полный прогон** - `pnpm --filter @omp/mobile typecheck`; `pnpm --filter @omp/mobile exec vitest run`. Expected: 0 errors, все тесты PASS.

---

### Task 5: Docs + device smoke + commit (gated)

**Files:**
- Modify: `docs/knowledge/12-Development/Code Map.md` (мобильная секция: tmdb-details + CatalogDetailScreen)

- [ ] **Step 1: Code Map** - одна строка про мобильный каталог-детали по образцу существующих строк.
- [ ] **Step 2: Device smoke (S21, 192.168.1.218:5555)** - Metro :8081; TMDB-часть требует Private DNS workaround (включить `one.one.one.one`, проверить, revert в конце); тап карточки → окно описания → «Смотреть» → список раздач → handoff (LAN 192.168.1.191:8088, без DNS-проблем) → фидбек; аппаратная «Назад» закрывает окно. Результаты - честно в отчёт.
- [ ] **Step 3: Commit** - ТОЛЬКО после явного разрешения владельца: `git add` затронутых файлов + `git commit` (feat: catalog detail screen with parser search and magnet handoff). Push/merge - отдельно, по разрешению.

---

## Self-review

- Покрытие спеки: goals → Tasks 1-4 (окно, «Смотреть», back); non-goals не реализуются; constraints → Global Constraints + Task 1 (Chip.key); checks → Task 4/5. Пробелов нет.
- Типы: `MediaDetail`/`DetailCastMember`/`DetailDeps`/`handoffOutcomeMessage` определены в Task 1/2/3 и переиспользуются без переименований.
- Пропорция: план ~ вровень со спекой; тела не транскрибированы.