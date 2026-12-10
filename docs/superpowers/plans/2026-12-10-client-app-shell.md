# OMP Client App Shell — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended for multi-phase work) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Довести Phase 2 «Client» до навигируемого каркаса: shared UI shell вместо плейсхолдера `<main />`, модель навигации/ввода на все три платформы (mobile bottom-bar, desktop side-bar + клавиатура, TV top-rail + D-pad), настройки (первый параметр — язык) и локализация ru/en с English fallback. Каталог, онбординг, TorrServer, аккаунты — вне объёма (объём клиентских ТЗ и Phase 3+; каталог — зона другого workstream).

**Architecture:** Прирост в существующий workspace `apps/client` (Preact + TypeScript + Vite, baseline Chromium 53). Чистая логика (platform, settings, i18n, router, focus) — отдельные модули без DOM-зависимостей, тестируемые vitest без DOM-библиотек (решение владельца 2026-12-10: новых тест-зависимостей нет). Представляющий слой — компоненты Shell/NavBar/StubScreen/SettingsScreen со всей стилизацией в `styles.css`/`desktop.css`/`tv.css` по 6 правилам клиентских ТЗ (§5); классы `.omp-*` BEM; значения только через `var(--omp-*)` из tokens.css. Платформенная специфика — через `PlatformAdapter` (input-режим + layout навигации) и CSS-переопределения `[data-omp-platform]`. Splash-компонент и phase-машина не меняются; `scaffoldInit` заменяется реальной boot-инициализацией через существующий шов `init`.

**Tech Stack:** TypeScript (strict), Preact 11, Vite 8 (target chrome53), vitest 4 (root), CSS custom properties. Ноль новых runtime-зависимостей (правило репозитория; стек зафиксирован клиентскими ТЗ), ноль новых тест-зависимостей (решение владельца, splash plan decision 27).

**Spec:** `docs/superpowers/specs/2026-12-09-tz-client-mobile.md` §4-6, `2026-12-09-tz-client-desktop.md` §3-6, `2026-12-09-tz-client-tv.md` §3-6 (все три — draft, ждут подтверждения владельца; этот план реализует каркас, не зависящий от спорных деталей экранов). Precedent формата: `docs/superpowers/plans/2026-12-09-splash-screen-implementation.md`.

**Baseline:** origin/main = `766c75f` (PR #13 splash merged). Worktree: `C:\Users\ANDYBUM\Projects\omp-v.2-client-shell`, branch `feat/client-app-shell`.

## Assistant Decision Register (flagged for owner)

| # | Decision | Basis | Owner action |
|---|----------|-------|--------------|
| 1 | Items of the navigation bar: Каталог / Новинки / Моё / Пульт / Настройки (5 items + mobile FAB «МОЁ»). | Design spec «TMDB Catalog — Android Phone Mockup» Extension 2 (approved by owner 2026-12-08). | Confirm, or send corrections. |
| 2 | TV navigation = horizontal top-rail + focus ring `--omp-color-active` 3px, no hover. | TV TZ §5.1-5.3 (draft). | Confirm with TV TZ. |
| 3 | Settings storage = in-memory + localStorage, key `omp.settings.v1`. | ADR-016 reserves device-local stores; IndexedDB is overkill for one parameter; `omp.settings.v1` versioned key leaves room for migration. | Accept; or require IndexedDB now. |
| 4 | i18n: ru/en catalogs, English fallback, keys are ASCII (`nav.catalog` …), no interpolation in v1. | English fallback = owner principle (repo language policy); ASCII keys are Chromium 53-safe and grep-friendly. | Accept; or add a third language. |
| 5 | Route table v1: `catalog`, `new`, `mine`, `remote`, `settings` — all stub screens except settings (real UI). | Phase 2 skeleton scope; catalog = zone of the other workstream. | Accept. |
| 6 | Settings screen accessible from all three platforms (mobile: FAB or the 5th item — decided in implementation by layout; desktop: sidebar; TV: top-rail). | All TZs include a settings screen in the nav model. | Accept. |
| 7 | `?platform=` gate remains the sole platform source; runtime sniffing deferred to the platform adapters phase. | Splash plan decision 4; no native bridge yet. | Accept. |

## Outside Scope

- Экраны каталога/Новых/Моё/Пульта (только stub-заглушки; каталог — зона другого workstream).
- Онбординг, аккаунты, TorrServer, реальные данные и сеть (Phase 3+).
- Нативные оболочки (Android/iOS/Tauri/webOS packaging) и runtime-определение платформы (нативные мосты — отдельный срез).
- Физическая проверка на TV (отложена владельцем; критерии с устройством остаются deferred).

## Правила выполнения

- Коммиты: локальные, после каждой задачи, сообщение в стиле репозитория (`feat(client): ...`, ASCII). Push/PR — только после явного разрешения владельца (правило репозитория).
- Baseline Chromium 53: в shipped-коде `apps/client/src` запрещены optional chaining (`?.`) и nullish coalescing (`??`) — прецедент splash-плана; Vite target chrome53 не отменяет правило.
- Стилизация (клиентские ТЗ §5): ноль inline-styles; значения только через `var(--omp-*)` из tokens.css либо явно derived layout-значения с обоснованием в комментарии (прецедент tv.css); классы BEM `.omp-*`.
- Новые тест-зависимости запрещены (решение владельца): DOM-компоненты не юнит-тестируются, чистая логика — да.
- Не трогать main worktree и чужие worktrees; работать только в `omp-v.2-client-shell`.

## Task 0: Рабочее пространство и baseline

Файлы: нет (проверки).

- [ ] Worktree `C:\Users\ANDYBUM\Projects\omp-v.2-client-shell`, branch `feat/client-app-shell` от `origin/main` (`766c75f`) — создан; убедиться: `git rev-parse HEAD` = `766c75f...`, `git status --short --branch` чистый.
- [ ] `pnpm install --frozen-lockfile` — OK (выполнено 2026-12-10, RC=0).
- [ ] `pnpm build` — OK (BUILD_RC=0; dist workspace-пакетов нужен для тестов).
- [ ] `pnpm test` — OK (TEST_RC=0 после build; без build падают `core/event-bus`/`core/module-manager` из-за несобранных dist — не регрессия).
- [ ] `pnpm lint` — OK (LINT_RC=0).
- [ ] `node tools/ci/architecture-checks.mjs` — OK (ARCH_RC=0).
- [ ] Зафиксировать результаты baseline в отчёте исполнителя (фактические выводы команд, не предположения).
- [ ] Закоммитить файл плана: `docs: client app shell implementation plan` (единственный коммит Task 0; push — по разрешению владельца).

## Task 1: Платформенный модуль (platform + adapters)

Файлы: `apps/client/src/platform/platform.ts`, `apps/client/src/platform/platform.test.ts`.

Зачем: сейчас тип `Platform` и парсер `?platform=` продублированы локально в `main.tsx`; skeleton-срез выносит канон в модуль и добавляет adapter-конфиг (input-режим + layout навигации) — Roadmap Phase 2 «Platform adapters» в минимальном виде.

- [ ] Тест (падает): `platform.test.ts` — `parsePlatform(search)`: `'mobile'|'desktop'|'tv'` принимаются; любой другой/пустой/отсутствующий параметр → `'mobile'` (дефолт, splash TZ §2 матрица).
- [ ] Реализация `platform.ts`: `export type Platform = 'mobile' | 'desktop' | 'tv'`; `export function parsePlatform(search: string): Platform` (принимает строку query, не DOM — чистая функция); `export interface PlatformAdapter { input: 'touch' | 'pointer-keyboard' | 'd-pad'; navLayout: 'bottom-bar' | 'side-bar' | 'top-rail'; }`; `export function getAdapter(p: Platform): PlatformAdapter` — mobile → touch/bottom-bar, desktop → pointer-keyboard/side-bar, tv → d-pad/top-rail.
- [ ] `main.tsx`: удалить локальный тип и парсер, импортировать `parsePlatform`/`Platform` из `./platform/platform`; поведение gate не меняется (`document.documentElement.dataset.ompPlatform` остаётся).
- [ ] Проверка: `pnpm --filter @omp/client test` (фильтр — имя пакета `@omp/client`, не директория), `pnpm --filter @omp/client typecheck`.
- [ ] Коммит: `feat(client): platform module with adapter config (Phase 2 skeleton)`.

## Task 2: Хранилище настроек (settings store)

Файлы: `apps/client/src/settings/settings.ts`, `apps/client/src/settings/settings.test.ts`.

Решение 3 (flagged): in-memory ядро + инъектируемый persistence (`StorageLike`), ключ `omp.settings.v1`; ADR-016 зарезервировал device-local store, IndexedDB для одного параметра избыточна.

- [ ] Тест (падает): дефолт `{ language: 'ru' }`; `set({ language: 'en' })` обновляет и уведомляет подписчиков; повторный `set` тем же значением не уведомляет; подписка без дублей; corrupt JSON в storage → дефолт без исключения; storage-исключение (throws) проглатывается и не ломает set.
- [ ] Реализация: `export type Language = 'ru' | 'en'`; `export interface SettingsState { language: Language }`; `export interface StorageLike { getItem(k: string): string | null; setItem(k: string, v: string): void }`; `export function createSettingsStore(opts?: { storage?: StorageLike; key?: string; initial?: Partial<SettingsState> })` → `{ get(), set(patch), subscribe(fn): unsubscribe }`. Ядро чистое (без DOM); localStorage-обёртка `createBrowserSettingsStore()` в том же файле под `typeof localStorage !== 'undefined'` (TV WebView/desktop/WebView mobile).
- [ ] Проверка: `pnpm --filter @omp/client test`, typecheck.
- [ ] Коммит: `feat(client): settings store with versioned localStorage persistence`.

## Task 3: Локализация i18n (ru/en, English fallback)

Файлы: `apps/client/src/i18n/i18n.ts`, `apps/client/src/i18n/catalog.ts`, `apps/client/src/i18n/i18n.test.ts`.

Решение 4 (flagged): каталоги ru/en; fallback-цепочка `requested locale → en → ключ`; ключи ASCII dot-notation; без интерполяции в v1.

- [ ] `catalog.ts`: `export const catalogs: Record<Language, Record<string, string>>`. Ключи v1 (минимум для skeleton): `nav.catalog` (Каталог/Catalog), `nav.new` (Новинки/New), `nav.mine` (Моё/My), `nav.remote` (Пульт/Remote), `nav.settings` (Настройки/Settings), `fab.mine` (МОЁ/My), `screen.stub` (Раздел в разработке/This section is in development), `settings.language` (Язык/Language), `settings.language.ru` (Русский/Russian), `settings.language.en` (English/English), `app.tagline` (Домашний кинотеатр. Пульт - ваш телефон. — переиспользовать строку splash, не дублировать вручную: импортировать константу, если она есть в splash-модуле, иначе завести здесь с ссылкой в комментарии).
- [ ] Тест (падает): `t('nav.catalog')` при locale `ru` → «Каталог»; при `en` → «Catalog»; неизвестный ключ → возвращается сам ключ; ключ, отсутствующий в ru, но присутствующий в en → English fallback; parity-тест: все ключи `en` есть в `ru` и наоборот (защита от расхождения каталогов).
- [ ] Реализация `i18n.ts`: `export type Translate = (key: string) => string`; `export function createTranslator(locale: Language): Translate` — чистая функция; смена языка = создание нового translator (компонентный уровень перерисовки через subscription на settings store).
- [ ] Проверка: `pnpm --filter @omp/client test`, typecheck.
- [ ] Коммит: `feat(client): i18n module with ru/en catalogs and English fallback`.

## Task 4: Роутер (чистая state-машина)

Файлы: `apps/client/src/navigation/router.ts`, `apps/client/src/navigation/router.test.ts`.

Образец: `splash/phase.ts` (чистая логика + generation/подписки). Решение 5 (flagged): маршруты `catalog|new|mine|remote|settings`, все stub кроме settings.

- [ ] Тест (падает): стартовый маршрут `catalog`; `go(id)` меняет current и уведомляет; `go` на текущий — no-op без уведомления; неизвестный id — no-op (состояние не меняется); `back()` возвращает к предыдущему (стек), при пустом стеке — no-op; `go` пушит в стек; subscribe/unsubscribe.
- [ ] Реализация: `export type RouteId = 'catalog' | 'new' | 'mine' | 'remote' | 'settings'`; `export const ROUTE_IDS: RouteId[]` (порядок = порядок nav-элементов); `export function createRouter(initial?: RouteId)` → `{ current(): RouteId; go(id: RouteId): void; back(): void; subscribe(fn: (r: RouteId) => void): () => void }`.
- [ ] Проверка: `pnpm --filter @omp/client test`, typecheck.
- [ ] Коммит: `feat(client): pure navigation router with back-stack`.

## Task 5: Модель фокуса (D-pad / клавиатура)

Файлы: `apps/client/src/navigation/focus.ts`, `apps/client/src/navigation/focus.test.ts`.

Зачем: TV top-rail и desktop side-bar навигируются стрелками/Tab; чтобы не тестировать DOM, фокус — чистая модель индекса, компонент лишь применяет классы.

- [ ] Тест (падает): `createFocusModel(size, { wrap })`; `move(1)`/`move(-1)`; при `wrap: false` за границы не выходим (clamp), при `wrap: true` — зацикливание; `current()`; подписчики уведомляются только при смене индекса; `size <= 0` — безопасный no-op (current = -1 или 0, зафиксировать выбор в тесте).
- [ ] Реализация: `export function createFocusModel(size: number, opts?: { wrap?: boolean })` → `{ current(): number; move(delta: number): void; subscribe(fn: (i: number) => void): () => void }`.
- [ ] Проверка: `pnpm --filter @omp/client test`, typecheck.
- [ ] Коммит: `feat(client): pure focus model for d-pad and keyboard navigation`.

## Task 6: Компоненты shell (Shell, NavBar, StubScreen, SettingsScreen)

Файлы: `apps/client/src/components/Shell.tsx`, `NavBar.tsx`, `StubScreen.tsx`, `SettingsScreen.tsx` (в `components/`, как `Splash.tsx`).

Юнит-тестов нет (запрет новых DOM-тест-зависимостей, правила выполнения); верификация — typecheck + build + Task 8 manual matrix.

- [ ] `Shell.tsx`: принимает `{ platform, adapter, settings, translate, router }` (создаются в App). Рендерит контейнер `.omp-shell` + `NavBar` + активный экран (`StubScreen` или `SettingsScreen`). Подписки через `useState`+`useEffect` на router/settings/focus (паттерн Splash.tsx: hooks, cleanup в return).
- [ ] Клавиатура/пультик (в Shell, по adapter.input):
  - `pointer-keyboard` (desktop): Tab/Shift+Tab — нативный фокус элементов; Enter/Space на nav-элементе — переход; Escape — `router.back()`.
  - `d-pad` (TV): ArrowLeft/ArrowRight → `focus.move(±1)` по nav-элементам (wrap); ArrowUp/ArrowDown — no-op в v1 (rail горизонтальный); Enter → перейти к сфокусированному элементу; Escape → `router.back()` (webOS Back пришлёт коды 8/461 — маппинг добавить в Task 8 manual-проверкой, в v1 покрываем Escape).
  - `touch` (mobile): тапы по nav; FAB «МОЁ» → `router.go('mine')`.
- [ ] `NavBar.tsx`: рендерит `ROUTE_IDS.map` → кнопка `.omp-nav__item` с меткой `translate('nav.' + id)`; активный — `aria-current="page"` + класс `--active`; TV-фокус — `data-focused` + `outline` (Task 7); `ref` на активный элемент при смене маршрута (фокус не теряем).
- [ ] `StubScreen.tsx`: `.omp-screen` + заголовок + `translate('screen.stub')`.
- [ ] `SettingsScreen.tsx`: `.omp-settings` + секция «Язык» (`translate('settings.language')`) + две опции ru/en (radio-группа или кнопки `aria-pressed`); выбор → `settings.set({ language })` → перерисовка всех меток через новый translator.
- [ ] Проверка: `pnpm --filter @omp/client typecheck`, `pnpm --filter @omp/client build`.
- [ ] Коммит: `feat(client): shell, navbar, stub and settings screens`.

## Task 7: Стили skeleton (styles.css, desktop.css, tv.css)

Файлы: `apps/client/src/styles/styles.css` (mobile-baseline + общие), `desktop.css`, `tv.css`.

- [ ] Общие/мобильные классы в `styles.css`: `.omp-shell`, `.omp-nav` (bottom-bar: фикс. снизу, высота 56px — derived, обоснование в комментарии: touch-target ≥ 40px mobile TZ §6 + запас), `.omp-nav__item`, `.omp-nav__item--active` (цвет `var(--omp-color-active)`), `.omp-fab` (мобильная FAB «МОЁ»: круг 56px, `var(--omp-color-active)` фон, `var(--omp-color-button-text)` текст, закреплена над баром), `.omp-screen`, `.omp-stub`, `.omp-settings`, `.omp-settings__option`. Все значения — `var(--omp-*)` или derived с комментарием. Ноль hex-литералов (criterion-4 grep splash-плана).
- [ ] `desktop.css`: `[data-omp-platform="desktop"]` — side-bar: слева, ширина 220px (derived, комментарий: sidebar TZ desktop), вертикальный список, фокус/актив через `outline: 2px solid var(--omp-color-active)` (ring на клавиатурном фокусе `:focus-visible`), hover-подсветка разрешена (`var(--omp-color-surface)`).
- [ ] `tv.css`: `[data-omp-platform="tv"]` — top-rail: сверху, высота 64px (derived, комментарий: TV TZ §5.1 rail), горизонтальный список, фокус-ринг `outline: 3px solid var(--omp-color-active); outline-offset: 2px` (TV TZ §5.2: 3px, `--omp-color-active`), НОЛЬ hover-правил (TV TZ: no hover), safe-zone 5% переиспользовать паттерн `--omp-tv-safe`, типографика rail через `--omp-tv-font-scale`.
- [ ] Проверка: `pnpm --filter @omp/client build`; grep-контроль: `Select-String -Path apps/client/src/styles/*.css -Pattern '#[0-9a-fA-F]{3,8}'` — совпадения только в `tokens.css`; `Select-String ... -Pattern 'style='` в `apps/client/src` — пусто.
- [ ] Коммит: `feat(client): skeleton styles per client TZ styling rules`.

## Task 8: Интеграция в App (замена плейсхолдера и scaffoldInit)

Файлы: `apps/client/src/App.tsx`, при необходимости `main.tsx`.

- [ ] `App.tsx`: удалить `scaffoldInit` и `<main />`; создать store/роутер/фокус-модель/translator в `App` (useState/useMemo); init-шов: проп `init` компонента Splash получает Promise, который (1) читает settings из localStorage (`createBrowserSettingsStore`), (2) резолвится после первого кадра — сети/async-работы в v1 нет (решение: skeleton без данных; таймаут splash 10с не задевает).
- [ ] Splash-компонент и `splash/phase.ts` НЕ меняются (контракт `init: () => Promise<void>` сохранён).
- [ ] Manual matrix (`pnpm --filter @omp/client dev`), зафиксировать факты:
  - `?platform=mobile` — bottom-bar 5 элементов + FAB; тапы переключают экраны; FAB → «Моё» (stub).
  - `?platform=desktop` — side-bar; Tab перемещает фокус, Enter активирует, Esc — back; язык переключается в Настройках, все метки меняются мгновенно.
  - `?platform=tv` — top-rail; стрелки двигают focus-ring, Enter активирует, Esc — back; hover отсутствует.
  - Перезагрузка страницы: язык сохраняется (localStorage `omp.settings.v1`); corrupt-значение не роняет app.
- [ ] Коммит: `feat(client): wire app shell into App, replace placeholder and scaffoldInit`.

## Task 9: Полная верификация

- [ ] `pnpm build` — RC=0.
- [ ] `pnpm test` — RC=0 (все пакеты, включая новые тесты client).
- [ ] `pnpm lint` — RC=0.
- [ ] `pnpm typecheck` — RC=0.
- [ ] `node tools/ci/architecture-checks.mjs` — RC=0.
- [ ] Grep-контроли Chromium 53: в `apps/client/src` нет `?.` и `??` (кроме строк/комментариев — проверять выборочно, зафиксировать вывод).
- [ ] Все выводы — фактические (цифры RC, счётчики тестов), без предположений (правило репозитория).

## Task 10: Документация

- [ ] `docs/knowledge/10-UX/UI Principles.md`: добавить разделы «Навигация» (модель трёх платформ: bottom-bar / side-bar / top-rail, ссылки на модули `navigation/*`, `platform/*`) и «Настройки и локализация» (ru/en, English fallback, ключ `omp.settings.v1`, модули `settings/*`, `i18n/*`). Стиль существующего файла (краткие абзацы, ссылки на ТЗ и модули).
- [ ] `docs/knowledge/14-Roadmap/Roadmap.md`: отметить пункты Phase 2 (Shared UI shell, Platform adapters, Navigation/input model, Settings/localization) как выполненные в рамках skeleton-среза. Устаревшие ссылки TorrServer Phase 0 НЕ править (отдельный pending docs-PR, не смешивать scope).
- [ ] Коммит: `docs: navigation, settings/i18n sections and roadmap phase-2 status`.
- [ ] Финальный отчёт владельцу: результат, файлы, проверки, риски, follow-up (по правилу AGENTS.md).

## Acceptance Criteria

1. `<main />`-плейсхолдер отсутствует; shell рендерит навигацию и экраны на всех трёх платформах.
2. Навигация: mobile bottom-bar (5 элементов + FAB «МОЁ»), desktop side-bar, TV top-rail — соответствие Decisions 1-2.
3. Ввод: touch-тапы (mobile), Tab/Enter/Esc (desktop), стрелки+Enter+Esc с focus-ring 3px `--omp-color-active` и без hover (TV).
4. Настройки: язык ru/en сохраняется между перезагрузками; смена языка мгновенно меняет все метки.
5. i18n: English fallback работает; parity ru/en подтверждён тестом.
6. Splash-поведение не изменилось (init-контракт сохранён, фаза ready, таймаут 10с нетронут).
7. Стили: ноль inline-styles, ноль hex вне tokens.css, BEM `.omp-*` (grep-доказательства в Task 7/9).
8. Baseline Chromium 53: нет `?.`/`??` в shipped-коде; build target chrome53 не тронут.
9. Все тесты/lint/typecheck/architecture-checks зелёные (фактические выводы Task 9).
10. Документация обновлена (Task 10).

## Risks

- Клиентские ТЗ — draft (ожидает подтверждения владельца): возможны правки лейблов/раскладок после подтверждения; skeleton-модули (router/focus/settings/i18n) от этого не страдают, риск ограничен CSS-деталями nav-баров.
- webOS Back button (коды 8/461) не покрывается без устройства — отложено вместе с TV-верификацией (решение владельца).
- Компоненты без юнит-тестов (запрет DOM-зависимостей): регрессии ловятся build/manual-матрицей; при появлении тест-библиотеки — покрыть.
- main worktree отстал и занят другим агентом: слияние этого среза с origin/main и координация docs-правок (UI Principles, Roadmap) — после мержа splash-наследников; мерж-конфликты в docs вероятны, разрешать через merge-commit по конвенции репозитория.

## Follow-ups (вне этого плана)

- Экраны каталога (другой workstream), онбординг, аккаунты, TorrServer (Phase 3).
- Runtime-определение платформы (нативные мосты) — отдельный срез Phase 2.
- Подтверждение владельцем трёх клиентских ТЗ + docs-PR для tz-client specs (вопрос владельцу открыт).
- TV-верификация (SSH dev-mode) — отложена владельцем.