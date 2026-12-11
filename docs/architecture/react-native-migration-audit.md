---
type: audit
status: approved (владелец, 2026-12-11)
date: 2026-12-11
tags: [architecture, react-native, mobile, migration, audit]
---

# Aудит: миграция мобильной платформы OMP v.2 на React Native (Фаза 1)

Основание: ТЗ «OMP v.2 — Миграция мобильной платформы на React Native» (владелец, 2026-12-11).
Область Фазы 1: только аудит. Исходный код, зависимости и конфигурация проекта не изменялись.

## 0. Референция аудита и метод

- Локальный checkout: ветка `main`, HEAD на момент аудита `f2b64a4` (merge PR #8).
- **Обновлено 2026-12-11 (после аудита):** локальный `main` синхронизирован с `origin/main` (`04c631f`, fast-forward; на `origin/main` смержены PR #14 `feat/client-app-shell` — Preact-клиент, #15 TV input UX, #16). Миграцию следует продолжать от `origin/main` = текущий `main`.
- Каталог-срез живёт в ветке `test/catalog-device-mockup` (worktree `omp-v.2-testapp`, HEAD `7481a59`, 5 коммитов поверх `origin/main`) и в `docs/tz-tmdb-catalog-design` (worktree `omp-v.2-tz-catalog-design`, HEAD `7aebd78`, 2 коммита). **Статус push (2026-12-11):** обе ветки запушены владельцем вручную (harness secret-guard блокировал push из-за ложных срабатываний в истории каталог-ветки); remote-ref'ы сверены через `git ls-remote`: `test/catalog-device-mockup` = `7481a59`, `docs/tz-tmdb-catalog-design` = `7aebd78`.
- Метод: четыре параллельных read-агентных исследования по непересекающимся областям (core+contracts; apps/client+test-app; нативный слой/TV/TorrServer/медиа/ADR; backend/tests/CI/тулинг) + личная проверка ключевых фактов через shell (refs, worktrees, версии). Все утверждения ниже снабжены путями к файлам или git-ref.
- Актуальная стабильная ветка React Native на дату аудита: 0.8x (версии 0.77–0.89 в docs reactnative.dev, декабрь 2026). Точная версия фиксируется в Фазе 2 после spike.

## 1. Текущая архитектура

### 1.1 Фактическая структура репозитория (main)

```
omp-v2/  (pnpm 12.26.0 workspace: contracts/*, core/*, tests/*)
├── apps/            # ТОЛЬКО README-скаффолды: android, client, desktop, ios, tv
├── contracts/       # events (пакет @omp/event-contracts), api (README-only)
├── core/            # contracts, diagnostics, event-bus, module-manager (пакеты @omp/*);
│                    # composition, permissions — README-only (ADR-011 D4)
├── modules/         # README + шаблон модуля; кода нет
├── platform/        # README-only
├── plugins/, examples/  # README + 2 примера JSON
├── backend/         # Go-скаффолд (README-only, без go.mod и .go файлов)
├── tests/           # integration — реальный пакет (@omp/tests-integration);
│                    # architecture, contracts, e2e, unit, fixtures — README-only
├── tools/ci/        # architecture-checks.mjs (zero-dep), watch-github.ps1
├── .github/workflows/ci.yml   # jobs: architecture-checks, test (Node 22, ubuntu)
└── docs/knowledge/  # vault (ADR-001..021, Roadmap, платформенные документы)
```

Каталога `packages/` в репозитории нет; целевая схема ТЗ (§4) с `packages/{contracts,domain,api,models,shared-utils,config}` — предложения на будущее, существующие файлы переносить без необходимости запрещено и этим ТЗ (§4).

### 1.2 Что реально реализовано (по состоянием на origin/main + каталог-ветку)

| Слой | Статус | Evidence |
|---|---|---|
| Контракты: JSON Schema 2020-12 → TS-типы + AJV-валидаторы (event envelope, module manifest) | Реализовано, Phase 1 (PR #5) | `contracts/events/src`, `core/contracts/src`, ADR-011 |
| Core: diagnostics, event-bus, module-manager (реестр, resolve, lifecycle) | Реализовано, Phase 1 | `core/*/src`, `tests/integration/src/core-phase1.test.ts` |
| Клиент (Preact 11 + Vite 8): shell, 3 платформенных адаптера, роутер, focus-модель, settings (localStorage), i18n ru/en, splash | Реализовано (PR #14 в origin/main; каталог-срез в `test/catalog-device-mockup`) | `apps/client/src/**` |
| TMDB-каталог: 9 рельсов «Все», XHR-клиент, кэш 6ч/60 записей, настройки ключа | Реализовано, проверено на S21 | `apps/client/src/tmdb/*`, `CatalogScreen.tsx` (ветка `test/catalog-device-mockup`) |
| Нативный Android-хост | Только тестовый WebView-APK (Java, без Gradle, «Test-only: no bridge»): кэш изображений TMDB, portrait-only | `test-app/app/src/main/**`, `test-app/build.ps1` (локальная ветка) |
| Нативный iOS/Android-хост, Kotlin/Swift-мосты, Tauri, TV-пакеты (Tizen/webOS) | **Отсутствуют полностью** (README-скаффолды; grep по всем веткам: ни одного .kt/.swift/Gradle/Xcode-артефакта) | `apps/*/README.md`, `git ls-tree` всех refs |
| TorrServer: дизайн (ADR-003/004/015/018/021, spec, research, Plans 1–6 proposed) | **Дизайн есть, кода нет** | `docs/knowledge/07-Integrations/*`, `docs/knowledge/11-ADR/*`, `docs/superpowers/plans/2026-12-08-torrserver-userdata-sync.md` |
| Медиаплеер: кандидат-документы (2160player / AVFoundation), контракты Player API | **Ни кода, ни research-дока** (Research Index: приоритетная тема, не сделана) | `07-Integrations/Player Integration.md`, `15-Research/Research Index.md` |
| Backend (Go, userdata/sync/pairing, TMDB gateway) | Скаффолд; контракты sync/sparspecify готовы (ADR-017) | `backend/`, `06-Backend/User Data and Sync.md` |
| React Native | **Ни одного упоминания** во всех ветках (git grep пуст) | — |

### 1.3 Документированный целевой стек (и конфликт с ТЗ)

- `docs/knowledge/05-Platforms/Platform Strategy.md` (status: proposed): Android/iOS = «Native Host + shared UI **(уточнить)**» + Kotlin/Swift bridge; TV = Web App; desktop = Tauri 2 + Preact.
- `omp.project.json` (строки 16–45): декларативно `android: native-host + kotlin-bridge`, `ios: native-host + swift-bridge + avfoundation`.
- Черновик ТЗ клиента mobile (`docs/superpowers/specs/2026-12-09-tz-client-mobile.md`, status: draft, не подтверждён владельцем): «единый shared UI (Preact) … рендеримый в WebView нативного хоста».
- **Новое ТЗ владельца (2026-12-11) меняет это решение для mobile**: RN вместо WebView. Конфликта с *утверждённым* ADR по вопросу UI-фреймворка нет (мобильная строка Platform Strategy помечена «уточнить», ТЗ mobile — неподтверждённый черновик), но есть жёсткий конфликт с **ADR-016 (approved)** — см. §9.
- Утверждённые ADR, связывающие миграцию: ADR-011 D5 (core/contracts — чистый TS без DOM/Node — помогает RN), ADR-002 (модульная платформа, build-time модули), ADR-008 (только официально опубликованный код в сборке хоста), ADR-015/018 (топология TorrServer, security-гейты), ADR-021 (QR-пейринг).

### 1.5 Инженерная инфраструктура (критично для RN)

- CI (`​.github/workflows/ci.yml`): 2 job на ubuntu-latest, Node 22, corepack+pnpm, SHA-pinned actions; jobs `architecture-checks` (`tools/ci/architecture-checks.mjs`) и `test` (`pnpm lint && pnpm build && pnpm test` = `pnpm -r ...`). Кэша нет; macOS-раннера нет; Java/Android-тулчейна нет.
- Node 22 в CI совместим с RN 0.8x (`react-native` engines: `^22.13.0 || ^24.3.0 || >= 26`). TS ^5.9, vitest ^4 — рабочие.
- `pnpm-workspace.yaml`: пакеты `contracts/*`, `core/*`, `tests/*`; **`apps/*` уже в workspace** (добавлен upstream в PR #14, вместе с `allowBuilds: esbuild` и override `css-what: ^8.1.0`) — для RN-миграции правка workspace не требуется.
- `eslint.config.js` (flat, ESLint 9): recommended поверх всего; node-globals только для `*.mjs`; запреты `node:*`/DOM-глобалов только для `contracts/**` и `core/**`. RN-конфиги (metro/babel `.js`) потребуют нового блока.
- `tools/ci/architecture-checks.mjs`: валидность JSON, UTF-8-no-BOM для .md/.json, allowlist верхнего уровня каталогов (`apps, backend, contracts, core, docs, examples, infrastructure, modules, platform, plugins, tests, tools`) → нативные каталоги RN должны жить внутри `apps/mobile/`, не в корне.
- Security-правила (`OMP-v2-GIT-AND-SECURITY-RULES.md`): keystores/сертификаты только в CI-secrets (§7, §11); credentials на мобильных — в защищённом системном хранилище (§12); lockfile + обоснование каждой новой зависимости (§17); no commit/push/merge без разрешения владельца; CodeRabbit — все findings до merge.

## 2. Обнаруженные проблемы

1. ~~**Локальный `main` отстаёт на 48 коммитов** от `origin/main`~~ — **решено 2026-12-11:** fast-forward до `04c631f` по разрешению владельца; клиент-shell (PR #14) и Roadmap Phase 2 done — в локальном `main`.
2. ~~**Каталог-срез и дизайн-ТЗ не запушены**~~ — **решено 2026-12-11:** ветки запушены владельцем вручную и верифицированы (`git ls-remote`). Контекст: harness secret-guard блокировал push из агента (3 ложных срабатывания: фиктивный JWT-фикстр в истории `client.test.ts` + переменные `apiKey`/`tokenRef` в `CatalogScreen.tsx`; guard сканирует все refs репозитория). Для будущих push из harness потребуется rewrite истории или exemption в конфигурации guard'а — отложено.
3. **Конфликт ADR-016 (approved): IndexedDB на всех платформах** против чистого RN (Hermes не имеет IndexedDB). Требуется ADR-поправка для mobile-хранилища до реализации (см. §9.1).
4. **`omp.project.json` и README декларативно фиксируют Kotlin/Swift bridge** — смена на RN меняет объявленное архитектурное решение; по правилам репозитория нужен ADR + подтверждение владельца, затем правки `omp.project.json`, `README.md`, `docs/knowledge/05-Platforms/*`, `apps/android|ios/README.md`.
5. **ajv компилирует валидаторы через `new Function` на import-time** (`core/contracts/src/validate.ts:13`, `contracts/events/src/validate.ts:10-13`; ajv `dist/compile/index.js`). Если целевой Hermes не поддерживает `new Function`/eval, импорт пакетов упадёт при загрузке. Не проверено в этой среде — обязателен smoke-тест в Фазе 2; fallback: AJV standalone precompile (см. §9.2).
6. **Устаревшие README пакетов** `core/{contracts,diagnostics,event-bus,module-manager}`: «scaffold only», хотя реализации и тесты существуют. Риск неверных выводов для агентов/разработчиков.
7. **Архитектурные тесты слоёв не реализованы**: `tests/architecture/` — README; единственная граница — `source-imports.test.ts` (`.js`-расширения в `core/contracts/tests`, `apps/` не сканируется). Циклы/запрещённые импорты не ловятся.
8. **Нативного кода нет вообще**: RN вводит первую в репозитории Gradle/Xcode-тулчейну; CI-политика запрещает сторонние GitHub Actions (только SHA-pinned официальные) — Android/iOS-джобы нужно строить на официальных actions.
9. **Плеер и TorrServer — design-only**: выбор Media3/ExoPlayer (ТЗ) расходится с документированными кандидатами (2160player / AVFoundation); research-дока по плееру отсутствует; нужны ADR/research до реализации (правило: не принимать открытые архитектурные решения самостоятельно).
10. **Рассинхрон Dashboard**: `00-Dashboard/OMP Dashboard.md` говорит «Phase 2 и далее: не начаты», Roadmap (origin/main) — Phase 2 done.
11. **Мусор в рабочем дереве main**: untracked `apps/client/src/assets/logo.svg`, `.qwen/`, два detached worktree в `.qwen/worktrees/`, незакоммиченные правки docs (`12-Development/OpenCode.md`, два superpowers-плана/спека). Не трогать без решения владельца, но учитывать при синхронизации.
12. **Ключ TMDB владельца** хранится в device-local localStorage (`omp.settings.v1`) тестового WebView-приложения. RN-приложение не читает localStorage WebView — миграция пользовательских данных при переходе невозможна «из коробки» (см. §9.6).

## 3. Карта совместимости (REUSE / ADAPT / REWRITE / REMOVE)

Классификация применительно к рантайму React Native (Hermes): нет DOM, нет window/document, нет Node.js built-ins, нет IndexedDB; `setTimeout`, `console`, Promise/Map/Set — предоставляются RN.

### 3.1 Shared-пакеты (core/, contracts/)

| Модуль | Класс | Обоснование |
|---|---|---|
| `@omp/diagnostics` | **REUSE** | Ноль зависимостей; только `console` + стандартный ES; DOM/Node-API отсутствуют (grep-чисто) |
| `@omp/event-bus` | **REUSE** | Чистый TS sync pub/sub поверх Map/Promise; веб-предположений нет; наследует transitively пункт про ajv |
| `@omp/module-manager` | **REUSE** | semver 7.8.6 — чистый CJS без Node built-ins; `setTimeout` есть в RN; **динамической загрузки кода нет** (eval/import()/fs отсутствуют, `entryPoint` манифеста нигде не консумируется — модули регистрируются as in-memory definitions; для RN это идеальный fit: статический импорт + регистрация) |
| `@omp/module-contracts` | **ADAPT** | `lifecycle.ts` — чистый TS (REUSE-качество); `validate.ts` — ajv.compile на import-time → см. риск §9.2 (standalone precompile) |
| `@omp/event-contracts` | **ADAPT** | Аналогично: top-level ajv.compile → `new Function` |
| Codegen-пайплайн (`scripts/codegen.mjs`, json-schema-to-typescript) | **BUILD-TIME OK** | Node-тулинг, в bundle не попадает; сгенерированный output — обычный TS, Metro бандлит напрямую. Действие: `pnpm codegen` перед RN-бандлингом (generated git-ignored, `.gitignore:66`) |
| `core/composition`, `core/permissions`, `contracts/api`, `modules/*`, `platform/*` | **N/A** | README-only, кода нет |

Итог по shared-ядру: **ни одного REWRITE**. Весь runtime-поверхность пакетов — стандартный ES2022 + console + setTimeout + ajv + semver.

### 3.2 Клиент (`apps/client/src`, ветка `test/catalog-device-mockup`)

| Модуль | Класс | Обоснование |
|---|---|---|
| `i18n/catalog.ts`, `i18n/i18n.ts` | **REUSE** | Чистые records + closure-переводчик, EN fallback, 47 ключей ru/en, parity-тест |
| `navigation/router.ts`, `focus.ts` | **REUSE** | Чистые subscription-stores без DOM; мапятся на состояние RN-навигации или переиспользуются как есть (focus — TV-специфична, для mobile можно не тащить) |
| `settings/settings.ts` (core `createSettingsStore`, порт `StorageLike`) | **REUSE** | Ядро чистое, storage инъектирован; тесты доказывают DOM-free |
| `settings/settings.ts` (`createBrowserSettingsStore`) | **ADAPT** | Единственная браузерная привязка; в RN — `StorageLike`-адаптер поверх AsyncStorage/MMKV/SQLite (тот же интерфейс, тот же defensive-guard) |
| `tmdb/catalog.ts` (rail-модель, `mapChip`, `airingNow`, `fetchRailChips`) | **REUSE** | Явно «pure functions + fetch-оркестратор, no DOM»; работает на инъектированном `TmdbClient`; покрыта тестами |
| `tmdb/client.ts` (cache, auth-эвристика, `get`/`checkKey`) | **REUSE core / ADAPT bindings** | Cache/auth/query-building чистые; `createXhrTransport` и `browserStorage` — браузерные; в RN транспорт можно упростить до fetch (RN-only код не ограничен Chromium-53), storage — через порт |
| `splash/phase.ts` | **ADAPT (minor)** | Чистая state-machine; единственное касание — `window.matchMedia('(prefers-reduced-motion)')` → RN `AccessibilityInfo.isReduceMotionEnabled` |
| `platform/platform.ts` | **ADAPT (minor)** | Чист except `URLSearchParams`; в mobile-only RN-приложении платформенный гейт схлопывается в константу; модуль остаётся для TV-сборки |
| `version.ts` | **ADAPT (trivial)** | `__OMP_APP_VERSION__` build-define → RN-аналог (babel-plugin/Constants) |
| 9 `*.test.ts` (чистая логика) | **REUSE** | Vitest, DOM-free by design; запускаются как есть или под RN-тест-раннером |
| `components/*.tsx` (Shell, NavBar, nav-icons, Splash, StubScreen, CatalogScreen, LazyImage, SettingsScreen, TmdbSettings), `App.tsx`, `main.tsx` | **REWRITE** | 100% Preact JSX/DOM (~1300 строк render-кода): `class=`, inline SVG, aria-*, DOM focus, IntersectionObserver, window keydown, CSS-классы. RN-аналоги: View/Text/Pressable/TextInput/Image, react-native-svg, FlashList, Platform. Внутренняя логика (rail token-guard loading, settings-подписки) переносится почти механически (те же имена хуков useState/useEffect/useRef/useMemo) |
| `styles/tokens.css` | **ADAPT** | 30 токенов 1:1 с Penpot — механический перенос в TS theme-объект; rem/vw-масштабирование → RN scale/Dimensions |
| `styles/styles.css`, `desktop.css`, `tv.css` | **REWRITE (mobile) / KEEP (TV)** | BEM CSS + `[data-omp-platform]` — только WebView; tv/desktop-override остаются в Preact-приложении |
| `assets/fonts/*.ttf`, `logo.svg` | **ADAPT** | TTF через нативный font-механизм RN (font.xml / Info.plist); SVG → react-native-svg или asset |
| `index.html`, `vite.config.ts` | **REMOVE (mobile only)** | Веб-entry; TV keeps |
| `test-app/**` (MainActivity.java, build.ps1, cdp-probe.mjs) | **REMOVE (mobile only)** | WebView-хост retiring для mobile; перенести в RN-контракт два продуктовых решения: **portrait-only** (owner 2026-12-11, AndroidManifest.xml:14-16) и **кэш изображений** (механика-ТЗ §3.4: 300 файлов, eviction, 10s timeout, network fallback) |

### 3.3 Нативный слой и интеграции

| Модуль/область | Класс | Обоснование |
|---|---|---|
| Kotlin/Swift bridge, native hosts | **N/A (не создаются)** | Кода нет никогда; RN-хост сам является нативным хостом (apps/mobile/android|ios). Отдельные «native host + bridge» скаффолды apps/android, apps/ios сохраняются как README или удаляются по решению владельца |
| Тестовый WebView-хост (`test-app`) | **REMOVE после RN** | Артефакт device-верификации; image-cache контракт переносится |
| TorrServer: дизайн (ADR-003/004/015/018/021, spec, research, Plans 1–6) | **REUSE (design)** | Интерфейсы `TorrServerClient`, `DiscoveryProvider/DiscoveryService`, `LocalEngine`, `TorrServerSourceStore`, `buildStreamUrl` (чистая функция), security-правила — runtime-agnostic, полностью переносимы |
| TorrServer: клиентская реализация | **MISSING (greenfield)** | Кода нет ни на одной ветке; в RN каждая платформенная точка — нативный модуль: mDNS `NsdManager`+`MulticastLock` (ADR-018), secure storage кредов (ADR-015/016), QR-камера (ADR-021), отложенный Android engine spike (форма A) |
| Sync engine (ADR-017) | **REUSE (design/core) / ADAPT (backing)** | Протокол LWW+outbox+cursor+tombstones runtime-agnostic; «outbox и курсор в IndexedDB (ADR-016); WS — транспорт app-слоя» → в RN StorageLike-адаптер + WS-транспорт |
| User data store (ADR-016) | **ADAPT/ADR** | IndexedDB недоступен в Hermes; см. §9.1 |
| Плеер | **MISSING (greenfield)** | Кода и research нет; контракты Player Integration (state, source, tracks, subtitles, seek, volume, errors, capabilities, lifecycle) — reusable starting point; Media3/AVPlayer выбора из ТЗ требует ADR/research |
| Backend Go | **N/A для mobile** | Скаффолд; mobile-клиент будет ходить в будущие `/v1/sync/*`, `/v1/pairing/*`, TMDB gateway (Phase 3.5) |

### 3.4 Инфраструктура

| Элемент | Класс | Действие для RN |
|---|---|---|
| `pnpm-workspace.yaml` | **Без изменений** | `apps/*` уже в workspace (upstream PR #14) |
| CI `ci.yml` | **ADAPT** | Android job (ubuntu + setup-java JDK 17 + gradlew; signing из secrets); iOS job (macOS runner, CocoaPods, secrets); кэш pnpm store опционально. Скрипт `build` у `@omp/mobile` должен быть SDK-free (например `tsc --noEmit`), иначе `pnpm -r build` в существующем Linux-джобе упадёт без Android SDK |
| `eslint.config.js` | **ADAPT** | Блок node-globals для `apps/mobile/**/*.{js,cjs}` (metro/babel конфиги — `.js`), test-globals для RN-тестов |
| `tools/ci/architecture-checks.mjs` | **Удовлетворяется по построению** | Держать всё внутри `apps/mobile/`; .md/.json UTF-8-no-BOM; валидные JSON |
| `tests/integration/source-imports.test.ts` | **Не затрагивается** | apps/ не сканируется |
| Security-правила | **Ограничивают** | Keystores/certs — только CI secrets; токены — Keychain/Keystore; lockfile; обоснование зависимостей |

## 4. Список переиспользуемых модулей (REUSE)

1. `@omp/diagnostics`, `@omp/event-bus`, `@omp/module-manager` — без изменений (ADR-011 D5 выполнен буквально).
2. `tmdb/catalog.ts` (rail-модель 9/4/4, `mapChip`, `airingNow`, `fetchRailChips`, `watchingCount`).
3. `tmdb/client.ts` — ядро (cache TTL/eviction, auth-эвристика v3/v4, query building) через инъекцию транспорта.
4. `i18n/*` (ru/en, 47 ключей, EN fallback, parity-тест).
5. `settings/settings.ts` core + `StorageLike` порт; `settings/modules.ts` реестр.
6. `navigation/router.ts` (in-memory stack; как альтернатива — React Navigation, см. §7).
7. Чистые тесты клиентских модулей (9 файлов) и integration-тест core.
8. Codegen-пайплайн контрактов (build-time).
9. Дизайны: дизайн-токены Penpot (30 шт., `tokens.css` 1:1), контракты TorrServer (ADR-003/004/015/018/021 + spec + research + Plans 1–6), sync-протокол (ADR-017 + User Data and Sync spec), модель user data (ADR-016/019/020), QR-пейринг-контракт (ADR-021), Player API contract checklist (Player Integration.md), image-cache контракт (механика-ТЗ §3.4), portrait-only правило (owner 2026-12-11).

## 5. Список модулей для адаптации (ADAPT)

1. `@omp/module-contracts` / `@omp/event-contracts` валидаторы: AJV standalone precompile (или подтверждение `new Function` на Hermes) — Файлы: `core/contracts/src/validate.ts`, `contracts/events/src/validate.ts`.
2. Settings persistence: `StorageLike`-адаптер поверх RN-storage (AsyncStorage/MMKV/SQLite) вместо localStorage; миграция `omp.settings.v1`/`omp.tmdb.cache.v1` — one-shot при первом запуске, если данные есть.
3. TMDB transport: XHR → fetch (RN-only код) или переиспользовать XHR-адаптер; image-cache → RN-механизм ( нативный модуль/Glide/Fresco-обёртка или expo-image), контракт §3.4 механики-ТЗ сохраняется.
4. `splash/phase.ts`: matchMedia → AccessibilityInfo.
5. `platform/platform.ts`: `?platform=` → Platform/хост-детект (в mobile-only сборке — константа).
6. `version.ts`: build-define → RN-механизм.
7. Токены: `tokens.css` → TS theme (значения 1:1; тёмная тема дефолт; светлая — опция).
8. Шрифты: TTF `@font-face` → нативная регистрация (Roboto 400/500/700).
9. `apps/android|ios/README.md`, `omp.project.json`, `README.md`, Platform Strategy/Mobile and Desktop/Architecture Overview, Roadmap — после ADR (разделы «технологические ориентиры»).
10. CI/ESLint/workspace — по таблице §3.4.
11. Черновик ТЗ mobile (`2026-12-09-tz-client-mobile.md`): продуктовые требования (онбординг, 8 состояний каталога, экраны TorrServer поиск/установка, security-правила подключения) остаются валидным входом; предпосылка «Preact в WebView» заменяется на RN — документ требует ревизии владельцем.

## 6. Список модулей для переписывания (REWRITE)

1. Весь presentation-слой мобильного клиента: 11 `.tsx` + `App.tsx`/`main.tsx` (~1300 строк Preact-рендер-кода) → RN-компоненты (View/Text/Pressable/TextInput/Image/FlashList/react-native-svg). Логика внутри компонентов (rail loading с token-guard, settings-подписки, focus-индекс для TV — не переносить) переносится почти механически.
2. CSS-стилизация мобильного UI (`styles.css` mobile-гейт) → RN StyleSheet/тема. `tv.css`/`desktop.css` не трогаются.
3. Нативные возможности за интерфейсами общих слоёв (Dependency Rules): mDNS (`NsdManager`), secure storage (Keychain/Keystore), QR-камера, player — как RN-адаптеры/ TurboModules в `apps/mobile/src/platform/`, не импортируемые shared-кодом.

REMOVE (только после подтверждения отсутствия использования и по разрешению владельца): `test-app/**` (после того как RN-хост перенесёт portrait + image-cache контракты и пройдёт device-верификацию), `index.html`/`vite.config.ts` в mobile-контексте (в TV-сборке остаются).

## 7. Предлагаемая архитектура

### 7.1 Структура монорепозитория (сопоставление с ТЗ §4)

```
omp-v2/
├── apps/
│   ├── client/        # KEEP: Preact — TV (Tizen/webOS) + desktop-web; без изменений
│   ├── mobile/        # NEW: React Native (Android phone/tablet + iPhone/iPad)
│   │   ├── src/
│   │   │   ├── app/          # composition root (App.tsx), init-секвенция
│   │   │   ├── navigation/   # React Navigation (bottom tabs + stack)
│   │   │   ├── features/     # catalog, settings, torrserver, player (feature-модули)
│   │   │   ├── components/   # нативная дизайн-система OMP (из токенов)
│   │   │   ├── theme/        # tokens.ts (из tokens.css 1:1), темы light/dark
│   │   │   └── platform/     # адаптеры: storage, secure storage, mDNS, image cache, player
│   │   ├── android/          # Gradle (внутри apps/mobile — требование allowlist CI)
│   │   ├── ios/              # Xcode/CocoaPods
│   │   ├── test/
│   │   └── package.json      # @omp/mobile
│   ├── android/       # KEEP README (или удалить по решению владельца: хостом стал apps/mobile)
│   ├── ios/           # KEEP README (аналогично)
│   ├── tv/, desktop/  # KEEP README
├── contracts/         # KEEP (events — пакет; api — OpenAPI-политика, future)
├── core/              # KEEP (diagnostics, event-bus, module-manager, contracts + заготовки)
├── modules/, platform/, plugins/, examples/, backend/, tests/, tools/, infrastructure/  # KEEP
└── docs/, scripts/    # KEEP
```

Каталог `packages/` из ТЗ §4 **не создаётся**: роли `packages/{contracts,api,models}` уже играют `contracts/` + `core/`; переносить существующие файлы без необходимости ТЗ запрещает. Открытый вопрос (не решать агентом): куда-promote переиспользуемую доменную логику клиента (tmdb-модель, i18n), чтобы TV-Preact и mobile-RN не дублировали её — вариант A: новый пакет `core/tmdb` (+`core/i18n`) с импортами из apps/client; вариант B: временный двойной импорт из apps/client до появления пакетов. Рекомендация: вариант A после Фазы 3 (требует правки TV-импортов и обновления Dependency Rules).

### 7.2 Правила слоёв (по Dependency Rules + ADR-002/008)

- RN-приложение — composition root в `apps/mobile`; shared-код не зависит от RN и Preact.
- Платформенные возможности (mDNS, secure storage, плеер, камера) — только за интерфейсами общих слоёв (`DiscoveryProvider`, `SecretStore`, будущий Player API), реализации в `apps/mobile/src/platform/`.
- Все RN-библиотеки — build-time bundled (ADR-008: динамическая загрузка кода запрещена; Hermes это и так не поддерживает).
- Mobile UI не изменяет TV-архитектуру: `apps/client` (TV/desktop) остаётся Preact/Chromium; общие пакеты сохраняют baseline Chromium-53-синтаксиса, если их потребляет TV-бандл (vite target chrome53), RN-only код может использовать современный синтаксис.

### 7.3 Зависимости (предложение; точные версии фиксируются в Фазе 2, каждая — с обоснованием по §17 security-правил)

| Зависимость | Назначение | Обоснование |
|---|---|---|
| `react-native` 0.8x (pin после spike), `react` 19.x (peer RN) | Фреймворк | Требование ТЗ; Hermes + New Architecture (Fabric/TurboModules/JSI) — default с 0.76+, включаются флагами Gradle/Xcode |
| `@react-navigation/native`, `native-stack`, `bottom-tabs` | Навигация | Требование ТЗ; де-факто стандарт; bottom-tabs совпадает с текущей 4-иконкой навигации |
| `react-native-reanimated`, `react-native-gesture-handler` | Анимации/жесты | Требование ТЗ; Reanimated 3.x на UI-thread (60/120 FPS цель) |
| `react-native-safe-area-context` | Системные области экрана | Требование ТЗ (system insets) |
| RN-storage: `@react-native-async-storage/async-storage` или `react-native-mmkv` | Настройки/кэш через `StorageLike` | Требование ТЗ (хранение); MMKV — синхронный, быстрее; выбор в Фазе 2/3. Альтернатива для ADR-016-поправки: SQLite (`op-sqlite`) — см. §9.1 |
| `react-native-keychain` (+ Android Keystore обёртка) | Токены/креды | Security §12: только защищённое системное хранилище |
| `react-native-svg` | Логотип/иконки навбара | Текущие SVG owner'а (nav-icons.tsx) |
| `@shopify/flash-list` (или FlatList) | Виртуализация рельсов/списков | Требование ТЗ (оптимизация больших списков) |
| Изображения: RN `Image` + нативный disk-cache (модуль или готовая обёртка) | Кэш постеров | Контракт механики-ТЗ §3.4 (300 файлов, eviction, fallback) |
| плеер: spike — `react-native-video` (ExoPlayer/AVPlayer подкапот) vs кастомный TurboModule Media3/AVPlayer | Медиа | Требование ТЗ (Media3/ExoPlayer + AVPlayer); выбор — после ADR/research (§9.4) |
| `jest` + `@testing-library/react-native` | RN-тесты | Стандарт RN; чистые shared-модули остаются на vitest |
| (опция) AJV standalone precompile | Валидаторы без `new Function` | Митигция §9.2, если smoke-тест на Hermes провалится |

Не предлагаются: Expo (ТЗ не требует framework; bare RN-проект даёт полный контроль нативных проектов; Expo — опция владельца), flutter/Dart (запрещены ТЗ), WebView (запрещён для основного UI).

### 7.4 Целевые показатели (ТЗ §7) — проверяются только измерениями

60 FPS база / 120 FPS на совместимых устройствах; отсутствие блокировок JS при сети; стабильная RAM при длительном использовании; замер на Release-сборках на реальных устройствах (Android — S21 доступен; iOS-устройство у владельца не подтверждено — риск §9.3). Никаких заявлений о достижении без измерений.

## 8. План миграции (фазы ТЗ §13, привязка к реальному репозиторию)

**Фаза 0 — решения и синхронизация (до кода; блокирующая):**
1. ~~Синхронизировать локальный `main` с `origin/main`~~ — **выполнено 2026-12-11** (fast-forward `f2b64a4` → `04c631f`; 4 коллизионных untracked-файла: 2 восстановлены из merge, 2 с локальными отличиями — в резервной копии `%TEMP%\opencode\pre-merge-backup-2026-12-11`).
2. Решить открытый вопрос хранилища mobile (ADR-016-поправка): (a) AsyncStorage/MMKV для настроек + SQLite для userdata-adoptions; (b) IndexedDB-polyfill в RN (не рекомендуется: Hermes-совместимость полифиллов не гарантирована, ломает дух «одной реализации»); (c) hybrid RN-shell+WebView (противоречит ТЗ «WebView запрещён для основного UI»). Рекомендация: (a).
3. ADR «Mobile stack: React Native» (супersed mobile-строк Platform Strategy/Architecture Overview/omp.project.json; фиксирует: RN 0.8x, Hermes, New Architecture, portrait-only, image-cache контракт, storage-решение) + подтверждение владельца.
4. ADR/research по плееру (Media3/ExoPlayer vs 2160player; AVPlayer/AVFoundation) — до Фазы 5.
5. ~~Push локальных веток каталога/ТЗ~~ — **выполнено 2026-12-11** (вручную владельцем вне harness; remote-ref'ы сверены). Отложенный follow-up: разблокировать push из harness (rewrite истории каталог-ветки или exemption в secret-guard).

**Фаза 1 — аудит:** этот документ. Критерий: отчёт представлен, остановка до разрешения владельца. **Выполнено 2026-12-11.**

**Фаза 2 — подготовка (apps/mobile skeleton):**
- RN init внутри `apps/mobile` (bare, TypeScript), `- "apps/*"` в pnpm-workspace; `@omp/mobile` package.json со скриптами `typecheck`/`test` (SDK-free) + отдельный `build:android`/`build:ios`.
- Hermes + newArchEnabled=true (Fabric/TurboModules/JSI); проверка Android debug-сборки и установки на S21 (adb, реальный устройства-тест); iOS-сборка — требует macOS (риск §9.3).
- **Smoke-тест ajv на Hermes**: `new Function('return 1')()` в bundle + импорт `@omp/event-contracts`; при провале — AJV standalone precompile.
- `pnpm codegen` как prebuild-шаг перед Metro.
- ESLint-блок для `apps/mobile/**/*.{js,cjs}`; CI: Android job (ubuntu+JDK17+gradlew, SHA-pinned официальные actions); iOS job откладывается до появления macOS-раннера (зафиксировать как known limitation).
- Критерии выхода: debug APK ставится и запускается на S21; typecheck/lint/тесты зелёные; architecture-checks проходят; TV-сборка не тронута.

**Фаза 2 выполнена 2026-12-11** (ветка `feat/apps-mobile-skeleton`; план `docs/superpowers/plans/2026-12-11-mobile-rn-phase2.md`): создан `@omp/mobile` (RN 0.89.0 bare, Hermes, New Architecture); debug APK (compileSdk 37, AGP 9.2.1, JDK 21) ставится и запускается на S21 (SM-G998B, Android 15); ajv smoke на Hermes — ok (`new Function` работает), fallback AJV standalone precompile не потребовался (§9.2 закрыт); storage по ADR-023 — MMKV (зависимость вводится в Фазе 3); `pnpm codegen` — prebuild-шаг; ESLint-блок для `apps/mobile/**/*.{js,cjs}`; CI-джоб `mobile-android` (ubuntu, JDK 21, `assembleDebug`, SHA-pinned actions); iOS-джоб отложен (нет macOS-раннера, §9.3). Критерии выхода выполнены: typecheck/lint/тесты/architecture-checks зелёные; TV-сборка не тронута.

**Фаза 3 — Shared Core интеграция:**
- Подключение `@omp/diagnostics`, `@omp/event-bus`, `@omp/module-manager`, контрактов в `apps/mobile/src/app` (composition root); `StorageLike`-адаптер; миграция настроек/кэша one-shot.
- Port чистых модулей клиента: `tmdb/catalog.ts`, `tmdb/client.ts` (fetch-транспорт), `i18n/*`, `settings` core, `splash/phase.ts` (AccessibilityInfo), `version.ts`. Решение по promote в `core/tmdb` (вариант A/B, §7.1).
- Тесты: все перенесённые чистые модули сохраняют покрытие; integration-тесты для адаптеров.
- Критерии: TMDB-ключ вводится в RN-settings и хранится в secure/storage-адаптере; rails-данные загружаются (fetch + кэш); тесты зелёные.

**Фаза 4 — UI (дизайн-система + экраны):**
- `theme/tokens.ts` из tokens.css (30 токенов 1:1; тёмная тема дефолт, светлая опция); Roboto 400/500/700 через нативную регистрацию.
- React Navigation: bottom-tabs (каталог/новинки/МОЁ-лого/пульт/настройки — текущая 4-иконка + лого) + stack; portrait-only; safe-area; масштабирование шрифтов системы; доступность (accessibilityLabel, reduce-motion).
- Экраны по макетам Penpot/ТЗ mobile: онбординг (вход/TorrServer поиск/установка — UI-заготовки под future-интеграцию), каталог (9 рельсов «Все» + 4 «Фильмы»/«Сериалы», состояния Главная/Загрузка/Пусто/Ошибка, чип-детали, фильтры bottom-sheet), настройки, «МОЁ».
- LazyImage → FlashList + нативный image-cache (контракт §3.4).
- Критерии: визуальное сверка с Penpot-досками «вариант C»/«рельсы»; device-тест на S21 (скриншоты); 0 блокировок JS при прокрутке (проfiler).

**Фаза 5 — Медиаплатформа:**
- Реализация по ADR из Фазы 0.4: `MediaPlayerService` контракт + AndroidMediaPlayerService (Media3/ExoPlayer) + IOSMediaPlayerService (AVPlayer); capabilities-модель различий (ТЗ §8: не считать идентичными).
- TorrServer клиент по Plans 1–3 (proposed → одобрить): `TorrServerClient`, `buildStreamUrl` (чистая), `DiscoveryService` + `NsdManager`-адаптер, `SecretStore` (Keychain/Keystore), security-гейты из CodeRabbit PR #5 (TV-only poll secret, TLS-only creds, redirect policy) — обязательны до реализации.
- Восстановление позиции, субтитры, аудио-дорожки, обработка потери соединения — по контракту Player Integration.
- Критерии: воспроизведение потока с LAN TorrServer на S21; iOS — при наличии устройства/сборки (иначе зафиксировать как ограничение приёмки).

**Фаза 6 — оптимизация:** замер FPS (60/120), RAM, time-to-interactive, пропускная способность изображений; Reanimated для требовательных анимаций; профилирование на Release-сборке. Без заявлений без измерений.

**Фаза 7 — приёмка:** регресс TV (apps/client не изменялся — проверить сборкой + device/webOS/Tizen smoke по возможности), релизные сборки (APK/AAB/Debug/Profile/Release; iOS — при наличии macOS), документация (knowledge vault обновлена согласно ADR), чек-лист ТЗ §14.

Правило перехода: следующая фаза не начинается при невыполненных критических критериях текущей (ТЗ §13).

## 9. Риски и ограничения

### 9.1 ADR-016 (IndexedDB на всех платформах) — главный блокер
Approved-решение требует IndexedDB (`omp-userdata`) на всех рантаймах; Hermes IndexedDB не имеет. Варианты: (a) ADR-поправка для mobile (рекомендуется: RN-storage + SQLite за тем же интерфейсом `UserDataStore`; «одна реализация на всех платформах» заменяется на «одна интерфейс-модель, платформенные backing-реализации» — это меняет decision driver ADR-016, нужно подтверждение владельца); (b) polyfill (хрупко); (c) hybrid WebView (противоречит ТЗ). До решения Фазы 3+ хранилище userdata/sync в RN не реализовывать.

### 9.2 ajv `new Function` на Hermes
Валидаторы contracts-пакетов компилируются на import-time через `new Function` (ajv codegen). Если Hermes запрещает — импорт падает сразу. Smoke-тест в Фазе 2; fallback: AJV standalone precompile (код валидаторов becomes обычным source, без runtime codegen; ajv-formats-форматы — чистые функции, совместимы). Риск средний, митигция готова.

### 9.3 iOS
- Нет macOS-раннера в CI и (не подтверждено) устройства владельца; iOS-сборка/приёмка могут быть отложены — зафиксировать явно.
- ADR-015: iOS — только сетевой TorrServer до формы C (XCFramework, юрзаключение GPL); OMP не распространяет бинарник TorrServer.
- AVPlayer/AVFoundation: App Store compliance, background modes, AVAudioSession — проверить до Фазы 5.
- CocoaPods + pnpm workspace: RN-экосистема yarn-centric; интеграция pod install с pnpm монорепо — проверить в Фазе 2 (известные практики работают, но это проверка, не догма).

### 9.4 Плеер
Выбор ТЗ (Media3/ExoPlayer, AVPlayer) не имеет документного предшественника (docs: 2160player/AVFoundation; research не сделана). Требуется ADR/research до кода. Media3 и AVPlayer не считать идентичными — capabilities-модель обязательна (ТЗ §8).

### 9.5 Android/TV-регрессии
- TV (Tizen/webOS) и desktop не изменяются; риск регрессии — только через общие пакеты. Митигция: baseline Chromium-53 для shared-кода, потребляемого TV-бандлом; добавить архитектурные тесты границ (сейчас отсутствуют — проблема §2.7).
- Первая Gradle-тулчейна в репозитории: CI-джобы строить на официальных SHA-pinned actions (политика репозитория); keystore — secrets.
- Portrait-only и image-cache контракты обязательно перенести (иначе регрессия продуктовых решений владельца).

### 9.6 Данные пользователя
Ключ TMDB и настройки живут в localStorage тестового WebView-приложения; RN-приложение их не прочитает. Фактически: тестовый APK — device-верификация, продуктивных данных нет; ключ владелец введёт заново (UI-подсказка «ключ хранится только на устройстве» сохраняется). Для будущего userdata-миграции (ADR-016/017) — механизм синхронизации через backend, не локальный перенос.

### 9.7 Процессные
- Любое изменение утверждённых решений — только через ADR + подтверждение владельца (AGENTS.md, git-security rules §22–23).
- Commit/push/merge — только с явного разрешения; CodeRabbit findings (любой severity) — фиксить до merge.
- Не удалять `test-app` и не трогать untracked-мусор main до явного решения владельца.
- Версии зависимостей: pin + lockfile; не обновлять всё одновременно (ТЗ §12.7).

### 9.8 Что НЕ меняется (гарантии ТЗ)
- Телевизионная архитектура (Preact/Chromium, `apps/client` TV-гейт, `tv.css`, d-pad адаптер) — без изменений.
- Desktop (Tauri 2 + Preact) — без изменений в этой задаче.
- Backend Go — без изменений (скаффолд).
- Существующие тесты не отключаются и не удаляются (ТЗ §10).

## 10. Проверки и критерии приёмки (ТЗ §14 → как measuring)

| Критерий ТЗ | Как проверяется на этом репозитории |
|---|---|
| Android/iOS RN без WebView | Отсутствует WebView в `apps/mobile`; код-ревью + сборка |
| TypeScript / Hermes / New Architecture / Fabric | gradle-флаги (`hermesEnabled`, `newArchEnabled`), bundle-инспекция, device-smoke |
| Media3 / AVPlayer / TorrServer | Фазa 5: device-тест воспроизведения + discovery на S21 |
| Общие контракты / бизнес-логика | core/contracts-пакеты импортируются RN-приложением без изменений; тесты зелёные |
| Смартфоны и планшеты | Адаптивная компоновка + device-тест (планшет — если есть устройство; иначе зафиксировать) |
| Настройки и история | RN-settings + userdata-адаптер (после ADR-016-поправки) |
| Тесты / производительность | jest+RTL, vitest для shared; FPS/RAM замеры на Release (ТЗ §7) |
| TV-версии работают | `pnpm --filter @omp/client` сборка + device/webOS smoke; shared-пакеты без изменений или с зелёными тестами |
| Релизные сборки | APK/AAB CI-джоб; iOS при наличии macOS |
| Документация актуализирована | knowledge vault + ADR + omp.project.json по ADR |

## 11. Итоговое резюме для владельца

1. **Аудит выполнен, код не изменялся.** Shared-ядро (core/contracts) переносимо в RN почти полностью (ни одного REWRITE); единственный технический риск — ajv `new Function` на Hermes ( smoke-тест + готовый fallback).
2. **Presentation-слой мобильного клиента — нативный rewrite** (~1300 строк Preact); логика (~55% строк клиента) переносится через порты. Токены Penpot и i18n переиспользуются 1:1.
3. **Главное решение до кода — хранилище mobile (ADR-016-поправка)** и ADR «Mobile stack: React Native». Без них Фазы 3+ нельзя начинать по правилам репозитория.
4. **Нативного кода нет — миграция не «переезжает», а строится с нуля** в `apps/mobile`; TV/desktop/backend не затрагиваются.
5. **Инфраструктура готова наполовину**: Node 22/TS 5.9/pnpm 12 совместимы с RN 0.8x; нужны точечные правки workspace (1 строка), ESLint, CI (Android job; iOS — macOS-раннер).
6. **Синхронизация**: `main` выровнен с `origin/main` (2026-12-11); каталог-ветки запушены владельцем вручную (harness secret-guard блокировал push из агента — ложные срабатывания в истории; follow-up: rewrite/exemption для будущих push).
7. План Фаз 2–7 с критериями выхода и списком зависимостей — в §7–8 выше.

*Агент-аудитор: остановлен по требованию ТЗ §15. Ожидает разрешения владельца на дальнейшие действия.*
