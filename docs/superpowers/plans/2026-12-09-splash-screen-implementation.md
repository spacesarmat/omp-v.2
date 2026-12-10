# OMP Splash Screen — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended for multi-phase work) or superpowers:executing-plans (for single-phase work). Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Реализовать splash screen OMP по owner-confirmed ТЗ `docs/superpowers/specs/2026-12-09-tz-splash-screen.md` (подтверждён владельцем 2026-12-09) для всех клиентов: двухслойная схема (нативный слой запуска + shared in-UI splash), пять обязательных элементов (логотип, «OMP», слоган «Домашний кинотеатр. Пульт - ваш телефон.», версия v{semver}, indeterminate-индикатор), фазы запуска (cold start / инициализация данных), таймаут 10 с → состояние ошибки с «Повторить», брендинг через токены Penpot (Penpot-first), доступность (reduced-motion, role="status", фокус на «Повторить») и приватность (ноль данных пользователя на splash). Web-клиент вне объёма (решение владельца 2026-12-09).

**Architecture:** Два слоя (ТЗ splash, раздел 2.1). (1) Нативный слой запуска: Android SplashScreen API, iOS LaunchScreen (статичный), фон окна Tauri на desktop — закрывают разрыв между запуском ОС и инициализацией WebView (критерий приёмки 9: нет белой вспышки). (2) Shared in-UI splash — единый Preact-компонент в `apps/client` с классами `.omp-splash*` в `styles.css`: показывается от инициализации WebView до готовности первого интерактивного экрана; для Desktop и TV — единственный слой. Нативные хосты (`apps/android`, `apps/ios`, `apps/desktop`, `apps/tv`) на момент планирования — скаффолды (только README.md): в этом плане они покрыты точными техническими спецификациями (координаты зависимостей, значения конфигов, минимальные версии), исполняемыми при появлении Gradle/Xcode/Tauri/Web App скаффолдов (клиентские ТЗ, Phase 2+); создание тулчейна в этот план не входит (решение ассистента, обоснование — раздел «Установленные факты», пункт 2). Shared-код splash (компонент, tokens.css, styles.css) связан TV-ограничениями совместимости: Chromium 53 (webOS 4.0) / Chromium 56 (Tizen 4.0) — блоки «TV-ограничения совместимости» Плана 1 и Task 2.4.

**Tech Stack:** TypeScript, Preact, Vite, vitest (уже в root), CSS custom properties (`tokens.css` как единственный источник дизайн-значений), CSS-классы `.omp-splash*` в `styles.css`/`desktop.css`/`tv.css`. Новые runtime-зависимости — только стек, зафиксированный клиентскими ТЗ (обоснование — Task 1.1).

**Spec:** `docs/superpowers/specs/2026-12-09-tz-splash-screen.md` (owner-confirmed 2026-12-09; критерии приёмки — раздел 6). Правила стилей: `docs/superpowers/specs/2026-12-09-tz-client-mobile.md` §5, `2026-12-09-tz-client-desktop.md` §5, `2026-12-09-tz-client-tv.md` §5. Платформы: `docs/knowledge/05-Platforms/Platform Strategy.md`, `Mobile and Desktop.md`, `TV Platforms.md`; UX: `docs/knowledge/10-UX/UI Principles.md`; приватность профилей: ADR-020. **Примечание (prerequisite):** три клиентских ТЗ (`2026-12-09-tz-client-mobile.md`, `2026-12-09-tz-client-desktop.md`, `2026-12-09-tz-client-tv.md`) выходят отдельными docs-PR и являются предварительным условием для полной верификации ссылок на их разделы (§5 и др.); для Task 1.2 резервным источником значений токенов служит встроенная таблица `:root` (30 токенов) настоящего плана.

**Статус (2026-12-10):** План утверждён владельцем. Коммит плана — отдельным docs PR после мержа PR #10 (параллельно с PR ТЗ шрифтов); реализация splash начинается после landing этого PR. Решения владельца по открытым вопросам 1–7 — в разделе «Открытые вопросы (владелец)» и реестре решений (пункты 24–27); `apps/client/src/assets/logo.svg` включён в PR #10 (commit 77895eb). **Гейт Penpot (Task 0.1) выполнен (2026-12-10):** токен `color.logo` = #E8EAF0 создан и верифицирован через Penpot MCP (token ID `3f1dcd51-11fe-802e-8009-1270f94931de` — evidence в Task 0.1); Task 1.2+ разблокированы.

## Установленные факты по репозиторию (2026-12-09)

1. `apps/client` — скаффолд: только `README.md` + `src/assets/logo.svg` (854 байта; ассет поставлен владельцем 2026-12-09: жёлтый #F5B700 контур + 10 перфорационных rect + play-треугольник #E8EAF0; структура сверена — ТЗ splash §3). Нет package.json, нет Vite/Preact, нет `components/`, нет `styles/`. Файл untracked в git (`git status`: `?? apps/client/src/`).
2. `apps/android`, `apps/ios`, `apps/desktop`, `apps/tv` — в каждом только `README.md` (скаффолды native host / Tauri / Web App; клиентские ТЗ: «реализация Phase 2+»). Нет Gradle/Xcode/Tauri-проектов, нет LaunchScreen, нет tauri.conf.json. Версии тулчейна (AGP/Kotlin, Xcode, Tauri) ни в одном документе репозитория не зафиксированы — выдумывать их запрещено (root AGENTS.md: «не принимать самостоятельно открытые архитектурные решения»).
3. grep по коду репозитория (`tokens.css|styles.css|omp-splash|SplashScreen`) — ноль совпадений: shared-стили и splash ещё не существуют; весь План 1 создаёт их с нуля.
4. `pnpm-workspace.yaml` — packages: `contracts/*`, `core/*`, `tests/*`. `apps/*` и `modules/*` пока не workspace-пакеты.
5. Root `package.json` — scripts build/lint/test/typecheck через `pnpm -r`; devDependencies: vitest ^4.1.11, typescript ^5.9.0, eslint ^9.
6. CI (`.github/workflows/ci.yml`): job `architecture-checks` (`node tools/ci/architecture-checks.mjs`) + job `test` (`pnpm install --frozen-lockfile`, `pnpm lint`, `pnpm build`, `pnpm test`).
7. `tools/ci/architecture-checks.mjs` — проверки: JSON-валидность; UTF-8 без BOM для всех `.md`/`.json` (включая этот план); схема top-level каталогов; целостность ADR.
8. `.editorconfig` — UTF-8, LF, final newline. Факт: существующий план TorrServer — LF, без BOM (проверено байтово).
9. `tsconfig.base.json` — module/moduleResolution NodeNext (Node-runtime); браузерный пакет `apps/client` переопределяет в своём tsconfig.
10. `eslint.config.js` — flat config, typescript-eslint recommended для всего репозитория; ограничения на Node/DOM-API только для `contracts/` и `core/`.
11. `modules/` — только README. `tests/` — рабочий пакет только `tests/integration` (vitest, 2 тест-файла); jsdom/happy-dom в репозитории нет нигде.
12. `docs/knowledge/05-Platforms/*` и `10-UX/UI Principles.md` — статус proposed; минимальные версии платформ зафиксированы владельцем в ТЗ splash §2.2 (этот план их не меняет).
13. Блоки требований владельца для TV-платформ: «Требования к разработке OMP v.2 для LG webOS 4.0» (89 пунктов: целевой движок Chromium 53, упаковка IPK, D-pad, ограниченные ресурсы) и «Требования к разработке OMP v.2 для Samsung Tizen 4.0» (143 пункта: WGT, подписание, Seller Office, AVPlay-адаптер). Уточнение владельца: Tizen 4.0 (2018) использует Chromium M56, а не M53 — Chromium 56 считать baseline Tizen; для webOS baseline — Chromium 53. Блоки вставляются как Приложение A в ТЗ splash параллельным docs-PR; план ссылается на номера пунктов этих блоков. ТЗ splash §2.2 уже фиксировал Chromium 56 для Tizen 4 (прецедент Seerr) — согласуется с уточнением владельца.
14. «ТЗ: Шрифты OMP v.2» (владелец, 2026-12-09): основной шрифт Roboto; начертания Regular 400 / Medium 500 / Bold 700; шрифты поставляются внутри приложения и загружаются без интернета (критерий 18); обязательная кириллица + латиница; форматы WOFF/TTF, WOFF2 — только при подтверждённой совместимости; независимость от системных шрифтов ТВ; единообразие отображения на всех платформах; fallback с поддержкой кириллицы; проверка на реальных устройствах (критерии 11–22). Решение владельца (2026-12-09): **iOS включён в список платформ ТЗ шрифтов** (п.2: «LG webOS, Samsung Tizen, Android TV, Android, iOS, Desktop.» — единственная owner-approved правка документа). Файл документа: `docs/superpowers/specs/2026-12-09-tz-fonts.md` (присутствует в рабочем дереве как untracked; сверено: п.2 содержит iOS). Для splash: splash-текст рендерится бандл-шрифтом; iOS-покрытие — минимальная версия 16+ (splash TZ §2.2).

## Утверждённые допущения (проверить владельцем)

1. ТЗ splash owner-confirmed (2026-12-09): содержание (5 элементов), двухслойная схема, слоган, имя токена `color.logo`, минимальные версии, порог таймаута 10 с — всё зафиксировано; план не переоткрывает эти решения (ТЗ §8.2).
2. Web-клиент вне объёма (решение владельца «пока не трогаем веб часть»; ТЗ splash §2/§7). Решение относится к браузерной web-платформе; TV web-app входит в объём и управляется блоками требований владельца webOS 4.0 / Tizen 4.0 (Приложение A ТЗ splash, через docs-PR) — это не противоречие.
3. `apps/client` — пустой скаффолд; План 1 создаёт минимальный shell (без экранов каталога/онбординга — это объём клиентских ТЗ, Phase 2+).
4. Нативные слои (Задачи 2.1–2.4) — технические спецификации, а не код: тулчейны не зафиксированы в репозитории (факт 2); создание нативных проектов — отдельные host-задачи.
5. Версия на этапе скаффолдов — build-time значение из `apps/client/package.json` (ТЗ §3 допускает build-time для TV/desktop; на mobile нативный слой передаёт версию — мост появится с хостами, Phase 2+). **RESOLVED (владелец, 2026-12-10):** цепочка «build-time сейчас → нативный bridge в Phase 2+» подтверждена владельцем (открытый вопрос 5 закрыт).
6. `apps/client/src/assets/logo.svg` должен быть закоммичен для CI-сборки apps/client. **RESOLVED (владелец, 2026-12-10):** ассет включён в PR #10 (commit 77895eb, файл `apps/client/src/assets/logo.svg` — сверено в diff PR); после мержа PR #10 ассет будет в репозитории, локальная untracked-копия — лишь состояние working-tree; действий от владельца не требуется. Блокирующий prerequisite для Task 1.5 в CI снимается после мержа PR #10 (открытый вопрос 2 закрыт).
7. ТЗ шрифтов применяется к splash-тексту (заголовок «OMP», слоган, версия, «Повторить», сообщение об ошибке): бандл Roboto 400/500/700 внутри приложения, ноль сетевых загрузок, fallback с кириллицей; iOS включён владельцем (решение 2026-12-09) — splash iOS 16+ покрывается тем же правилом. Начертание splash-заголовка решено владельцем (2026-12-10, открытый вопрос 7 закрыт): заголовок «OMP» рендерится Roboto Bold 700; токен `--omp-weight-semibold` (600) остаётся определённым, но заголовок использует 700 (решение 25; Task 1.3).

## Platform Matrix (splash)

| Платформа | Слои splash | Минимальная версия (ТЗ §2.2) | Скаффолд-состояние |
|---|---|---|---|
| Android Phone | Native (SplashScreen API) + in-UI splash | Android 12+ (API 31) | только README.md |
| Android TV-приставки | те же слои, что Phone (правило устройств ТЗ §2.2) | Android 8+ (API 26) | только README.md |
| iOS | Native (LaunchScreen, статичный) + in-UI splash | iOS 16+ | только README.md |
| Windows | In-UI splash + фон окна Tauri | Windows 11 | только README.md |
| macOS / Linux | In-UI splash + фон окна Tauri | не заданы владельцем (примечание без блокировки, ТЗ §8.1) | только README.md |
| Samsung Tizen 4+ | Только in-UI splash | Tizen 4+ (Chromium 56 baseline) | только README.md |
| LG webOS 4+ | Только in-UI splash | webOS 4+ (baseline Chromium 53) | только README.md |
| Web | — | — | вне объёма (решение владельца) |

## План 0 — Брендинг: токен Penpot (внешний гейт)

### Task 0.1: Токен Penpot `color.logo` = #e8eaf0 (набор Global)

**Исполнитель:** агент через Penpot MCP (**решение владельца, 2026-12-10** — открытый вопрос 1 закрыт: «Через Penpot MCP»). **Гейт:** блокирует Task 1.2 и все последующие кодовые шаги (правило Penpot-first: ТЗ splash §4; mobile-ТЗ §5.2 правило 6 — «значение без токена в Penpot не появляется в коде»); гейт-семантика сохранена полностью. **Статус гейта: SATISFIED (2026-12-10)** — токен создан и верифицирован через Penpot MCP (evidence ниже); Task 1.2+ разблокированы.

- [x] Внести токен `color.logo` = #e8eaf0 в Penpot-файл «OMP», набор Global (whitelist логотипа; имя подтверждено владельцем 2026-12-09 — ТЗ splash §4, §8.2 п.6). — **Выполнено 2026-12-10** через Penpot MCP (агент, по решению владельца «Через Penpot MCP»).
- [x] Проверить наличие токена в наборе Global: чтение через Penpot MCP или скриншот UI Penpot. — **Выполнено 2026-12-10** через Penpot MCP (метод верификации — в evidence ниже).
- [x] Evidence: ID токена / ссылка на скриншот, приложенные к плану (**решение владельца, 2026-12-10**); конвенция evidence — см. Verification Matrix плана TorrServer. — **Evidence приложены (блок ниже).**
- [ ] Примечание: привязка токенов к фигурам через plugin-API не работает (mobile-ТЗ §8: applyTo* — заглушки; макет хранит сырые цвета) — проверка идёт по наличию токена в наборе, а не по привязке к фигурам.
- [ ] Критерии приёмки ТЗ: #2, #3.

**Evidence Task 0.1 (создано и верифицировано 2026-12-10 через Penpot MCP):**
- Токен: `color.logo`, тип `color`, значение `#E8EAF0` (resolvedValue: `#E8EAF0`) — case-insensitive совпадение с owner-confirmed токеном splash TZ `color.logo` = #e8eaf0.
- Набор: Global (active: true); файл: OMP (id `5b5434ad-cdfe-80c3-8009-10edee010721`).
- Token ID: `3f1dcd51-11fe-802e-8009-1270f94931de`. Создан 2026-12-10 через Penpot MCP (исполнение агента, по решению владельца «Через Penpot MCP»).
- Метод верификации: `penpotUtils.findTokenByName('color.logo')` возвращает токен; `tokenOverview()` отображает `color.logo` в цветовой группе Global; tokenCount набора увеличен 30 → 31.
- Evidence URL: https://design.penpot.app/?screen=workspace&team-id=5b5434ad-cdfe-80c3-8009-10edd9144352&file-id=5b5434ad-cdfe-80c3-8009-10edee010721&page-id=b3213a97-d2ad-8065-8009-114c481bbfad&layout=layers

## План 1 — Shared UI: apps/client (минимальный shell + splash)

### TV-ограничения совместимости (Chromium 53/56) — ограничение плана для всего shared-кода splash

Основание: блоки требований владельца «OMP v.2 — LG webOS 4.0» (89 пунктов) и «OMP v.2 — Samsung Tizen 4.0» (143 пунктов) — вставляются как Приложение A в ТЗ splash через docs-PR; ссылки на номера пунктов ниже — по этим блокам. Базовые движки: webOS 4.0 — Chromium 53 (пункты 7–8); Tizen 4.0 — Chromium 56 (уточнение владельца: Tizen 4.0 (2018) — Chromium M56, не M53; пункт 9 и блок уточнения). Общий знаменатель для shared-кода — **Chromium 53** (решение 18).

- [ ] Решение «web вне объёма» (ТЗ splash §2/§7) относится к браузерной web-платформе; TV web-app входит в объём и управляется блоками владельца — противоречия нет.
- [ ] CSS: в классах splash запрещены возможности недоступные на Chromium 53/56: `gap` у flex/grid (84+), `inset` (87+), `:focus-visible` (87+), `clamp()`/`aspect-ratio` (79+); `prefers-reduced-motion` (74+) движками игнорируется — деградация в «анимация всегда» задокументирована (риск 2). CSS custom properties (49+) и `var()` безопасны.
- [ ] JS: ноль optional chaining (`?.`, 80+) / nullish coalescing (`??`, 80+) в shipped-бандле без транспиляции (webOS 8–9, Tizen 11/16); целевая транспиляция настраивается в vite.config.ts (Task 1.1); полифиллы — только при необходимости (webOS 11, Tizen 13); неподдерживаемые Web API — только через адаптеры (webOS 12, Tizen 14).
- [ ] `<script type="module">` (ES modules) не поддерживается на Chromium 53/56 (появились в Chrome 61): дефолтный ESM-вывод Vite несовместим с TV-движками; отдельная TV-конфигурация сборки (classic script/IIFE или plugin-legacy) — работа TV-client-phase (webOS 19/53–61, Tizen 22/80–93, Tizen 143); splash-артефакты остаются toolchain-agnostic (решение 17; открытый вопрос 6).
- [ ] Ограниченные ресурсы ТВ (webOS 5/62–69, Tizen 5/94–104): splash лёгкий — один небольшой SVG, CSS-only спиннер без JS-таймеров, без code splitting (Task 1.1); webOS 31 / Tizen 40 «минимизация тяжёлых анимаций» — анимации только transform/opacity.
- [ ] Preact и зависимости: проверка совместимости на реальном телевизоре — отдельный шаг верификации (Tizen 17, webOS 10/82); результаты не выдумываются; отложенная device-проверка (Task 3.3).

### Шрифтовые ограничения (ТЗ шрифтов, владелец 2026-12-09) — ограничение плана для splash-текста

Основание: `docs/superpowers/specs/2026-12-09-tz-fonts.md` — «ТЗ: Шрифты OMP v.2» (владелец, 2026-12-09; вливается docs-workstream; путь подтверждён владельцем). Список платформ (п.2, owner-approved правка 2026-12-09): LG webOS, Samsung Tizen, Android TV, Android, **iOS**, Desktop. Критерии приёмки 11–22; splash-релевантные элементы: заголовок «OMP», слоган (кириллица), версия, кнопка «Повторить», сообщение об ошибке.

- [ ] Основной шрифт — Roboto, бандл внутри приложения (п.1/3): файлы в `apps/client/src/assets/fonts/`, начертания 400/500/700 (п.4); ноль сетевых/CDN-загрузок — загрузка без интернета (п.18, критерий 18).
- [ ] Форматы: WOFF/TTF; WOFF2 — только при подтверждённой совместимости (п.6): на Chromium 53/56 WOFF2 поддерживается с Chrome 36, но правило владельца требует подтверждения — шаг верификации (Task 3.3), результаты не выдумываются.
- [ ] Кириллица обязательна (п.5): слоган и «Повторить» — кириллица; проверка на отсутствие tofu/пропусков (критерии 12/13), включая реальные устройства LG webOS 4.x / Samsung Tizen 4.x (критерий 20; отложено — device-верификация) и iOS 16+ (решение владельца 2026-12-09: iOS в списке платформ).
- [ ] Независимость от системных шрифтов ТВ (п.7): обязательная зависимость — только бандл; системные шрифты допустимы лишь как fallback (п.9).
- [ ] Splash не блокируется на загрузке шрифта: `font-display: swap` (на Chromium 53/56 игнорируется — дефолтное поведение, риск 10); резервный стек с кириллицей гарантирует читаемость при недоступности Roboto (критерий 22); взаимодействие с таймаутом 10 с: таймер измеряет инициализацию, не загрузку шрифтов (локальные ассеты).
- [ ] Единообразие отображения между платформами (п.8): единый бандл шрифтов + единые CSS-классы; проверка после перезапуска приложения (критерий 21).
- [ ] iOS: Roboto 400/500/700 доступны в бандле iOS-приложения (Info.plist `UIAppFonts` — указание владельца 2026-12-09) и в веб-бандле apps/client для WebView; то же правило без сети; fallback с кириллицей; верификация рендеринга на iOS 16+ (Task 2.2, Task 3.3).
- [ ] Начертание splash-заголовка — **решено (владелец, 2026-12-10; открытый вопрос 7 закрыт, решение 25):** «Заголовок - Bold 700» — заголовок «OMP» рендерится Roboto Bold 700 (уже в бандле 400/500/700 по ТЗ шрифтов п.4); токен `--omp-weight-semibold` (600) остаётся определённым в tokens.css, но splash-заголовок использует 700 (Task 1.3).

### Task 1.1: Workspace-бутстрап пакета apps/client

**Files:** Create: `apps/client/package.json`, `apps/client/tsconfig.json`, `apps/client/vite.config.ts`, `apps/client/index.html`, `apps/client/src/main.tsx`, `apps/client/src/App.tsx`. Modify: `pnpm-workspace.yaml`.

**Зависимости (обоснование по правилу репозитория «не добавлять зависимости без обоснования»):**

| Зависимость | Где | Обоснование |
|---|---|---|
| preact | dependencies | Стек зафиксирован клиентскими ТЗ (mobile §2, desktop §2, tv §2): «Preact + TypeScript + Vite»; splash — первый компонент |
| @preact/preset-vite | devDependencies | Стандартный Vite-плагин Preact JSX (стек по ТЗ) |
| vite | devDependencies | Стек по ТЗ; build/dev-server apps/client |
| typescript, vitest | root (существующие) | Уже в репозитории (root package.json) — не новые |

- [x] package.json: name `@omp/client` (scope @omp — прецедент: @omp/torrserver, @omp/userdata, @omp/pairing в плане TorrServer), private, type module; scripts: `dev` (vite), `build` (vite build), `test` (vitest run), `typecheck` (tsc --noEmit). Версии зависимостей фиксируются в pnpm-lock.yaml на момент реализации (без плавающих добавлений). **Решение ассистента:** имя пакета и набор scripts — по конвенции репозитория и требованиям CI (`pnpm -r build/test`).
- [x] tsconfig.json: extends `../../tsconfig.base.json` с переопределением module/moduleResolution (ESNext/Bundler — base рассчитан на NodeNext/Node-runtime; apps/client — браузер), `jsx: react-jsx` + `jsxImportSource: preact`, strict, noEmit, include: ["src"].
- [x] vite.config.ts: плагин @preact/preset-vite; `base: './'` (загрузка ассетов из WebView/file:// — **решение ассистента**, с комментарием); define `__OMP_APP_VERSION__` из version package.json — единственный источник версии (ТЗ §3: «значение должно отражать фактическую версию сборки, не захардкоженный литерал в компонентах»); `build.target`, совместимый с Chromium 53/56 (точный esbuild-значение — шаг верификации по dist-выводу, например `chrome53` или `es2015`); без code splitting (один чанк — ограничение ресурсов ТВ, блок TV-ограничений); примечание: дефолтный ESM-вывод Vite не поддерживается TV-движками — TV-конфигурация сборки относится к TV-client-phase (решение 17, открытый вопрос 6).
- [x] index.html: lang="ru"; meta viewport `width=device-width` (mobile-ТЗ §2: baseline 360×800 CSS px, минимум 320 px); title «OMP»; `<div id="root">`; module-скрипт `/src/main.tsx`. Ноль инлайн-стилей, ноль `<style>`-блоков (mobile-ТЗ §5.2 правило 1).
- [x] main.tsx: рендер `<App />`; определение платформы — чтение `?platform=` из URL, allowlist `mobile|desktop|tv`, default `mobile`; установка `document.documentElement.dataset.ompPlatform` (**решение ассистента**: один бандл без форков шаблонов — критерии клиентских ТЗ «без форков шаблонов»; хосты могут передавать платформу URL-параметром или переопределять через bridge в Phase 2+).
- [x] App.tsx: минимальный placeholder `<main>` (реальные экраны — объём клиентских ТЗ). **Важно (порядок задач):** `<Splash>` НЕ импортируется и НЕ рендерится в Task 1.1 — компонент создаётся только в Task 1.4, иначе typecheck/build этого шага не могут разрешить его; интеграция `<Splash>` в App.tsx выполняется в Task 1.5 (после Task 1.4).
- [x] pnpm-workspace.yaml: добавить `"apps/*"` в packages (**решение ассистента**: у остальных apps/* нет package.json — pnpm их игнорирует; будущие хосты регистрируются автоматически).
- [x] Run: `pnpm install` → обновлён pnpm-lock.yaml (CI использует `--frozen-lockfile`).
- [x] Prerequisite (блокирующий): ассет `apps/client/src/assets/logo.svg` включён в PR #10 (commit 77895eb; **решение владельца, 2026-12-10** — открытый вопрос 2 закрыт); после мержа PR #10 файл присутствует в checkout и CI-сборка apps/client не блокируется; локальная untracked-копия — лишь состояние working-tree.
- [ ] Verification: `pnpm install` — успех; `pnpm --filter @omp/client typecheck` и `pnpm --filter @omp/client build` → создан dist/; root `pnpm lint` проходит (eslint flat config покрывает новые TS-файлы).
- [ ] Критерии приёмки ТЗ: фундамент для #1–#8.

### Task 1.2: tokens.css — 32 переменных, включая --omp-color-logo и --omp-color-logoAccent

**Files:** Create `apps/client/src/styles/tokens.css`. **Гейт:** Task 0.1 проверена (Penpot-first: ТЗ splash §4 — «токен вносится сначала в Penpot-файл, затем в tokens.css; до этого цвет логотипа в код не вводится»). **Гейт пройден (2026-12-10):** токен `color.logo` в наборе Global Penpot-файла OMP (token ID `3f1dcd51-11fe-802e-8009-1270f94931de` — evidence в Task 0.1); шаг разблокирован.

- [x] `:root` — 30 токенов 1:1 из таблицы mobile-ТЗ §5.4: 7 color (bg #101115, surface #181b22, text #eeeeee, muted #9aa1ab, active #3add83, important #f5b700, buttonText #101115), 8 radius (2/4/6/8/9/11/16/20 px), 6 spacing (4/6/8/12/16/20 px), 7 font-size (9/10/11/12/14/16/20 px), 2 weight (400/600; `--omp-weight-semibold` (600) остаётся определённым, но splash-заголовок использует Bold 700 — решение владельца 2026-12-10, решение 25).
- [x] Добавить `--omp-color-logo: #e8eaf0;` — 31-я переменная, токен Penpot `color.logo` (имя подтверждено владельцем; ТЗ splash §4). Добавить `--omp-color-logoAccent: #f5b700;` — 32-я переменная, НОВЫЙ токен Penpot `color.logoAccent` (значение #F5B700, набор Global, Penpot ID `3f1dcd51-11fe-802e-8009-128f8acd4570`, создан 2026-12-10 по решению владельца — Penpot-first evidence); splash-специфичное отклонение от 1:1-таблицы mobile-ТЗ §5.4 (согласовано владельцем 2026-12-10).
- [x] Комментарий-шапка: источник — Penpot «OMP», набор Global; таблица соответствия — mobile-ТЗ §5.4; порядок Penpot-first соблюдён (Task 0.1 → этот файл).
- [x] **Решение ассистента:** создать все 30+2 токенов сразу, а не только нужные splash — значения зафиксированы ТЗ (не выдумываются), splash-классы используют большинство (bg/text/muted/spacing/font/weight); частичный файл был бы переделан в задачах клиентских ТЗ.
- [ ] Verification: `git grep --untracked -c -- "--omp-" -- apps/client/src/styles/tokens.css` → 32; значение #e8eaf0 (color.logo) и переменная --omp-color-logoAccent присутствуют; ручная сверка базовых 30 токенов с таблицей mobile-ТЗ §5.4. Критерии приёмки ТЗ: #2, #3, #4.

### Task 1.3: styles.css — BEM-блок .omp-splash*

**Files:** Create `apps/client/src/styles/styles.css`.

- [x] `@import './tokens.css';` (mobile-ТЗ §5.1: styles.css — все классы; tokens — единственный источник значений).
- [x] База: `body` — margin 0; background var(--omp-color-bg); color var(--omp-color-text); стек шрифтов: 'Roboto' (бандл из приложения — ТЗ шрифтов п.1/3) + резервный стек с поддержкой кириллицы (ТЗ шрифтов п.9; **решение ассистента**: конкретный fallback — 'Segoe UI'/system-ui/sans-serif с комментарием-обоснованием по mobile-ТЗ §5.2 правило 3 «исключения — с комментарием-обоснованием»; в Penpot нет токена font-family).
- [x] Шрифты (ТЗ шрифтов, владелец 2026-12-09): блок `@font-face` в styles.css — family 'Roboto', начертания 400/500/700 (ТЗ шрифтов п.4), файлы из `apps/client/src/assets/fonts/` (Vite бандлит url() в dist); ноль сетевых/CDN-загрузок — только локальные относительные пути (ТЗ шрифтов п.3/18); `font-display: swap` как прогрессивное улучшение (на Chromium 53/56 игнорируется — дефолтное поведение, риск 10); splash не блокируется на успехе загрузки шрифта: резервный стек с кириллицей гарантирует читаемость (критерий 22 ТЗ шрифтов); **решение ассистента**: @font-face в styles.css (структура файлов клиентских ТЗ §5.1 не меняется; вынос в fonts.css — тривиальный follow-up при росте объёма).
- [x] `.omp-splash`: position fixed, top/right/bottom/left 0 (**решение ассистента**: не свойство `inset` — Chromium 53/56 baseline (webOS 4 / Tizen 4), TV-ТЗ §2, ТЗ splash §2.2); background var(--omp-color-bg) (ТЗ §4: тёмная тема — дефолт); flex-колонка, центрирование по обеим осям (ТЗ §4); transition opacity 180 ms (ТЗ §3.1: затухание ≤200 мс — **решение ассистента:** 180 мс); `.omp-splash--hiding { opacity: 0 }`.
- [x] Отступы стека логотип → название → слоган через margin: `.omp-splash__logo { margin-bottom: var(--omp-spacing-3) }`, `.omp-splash__title { margin-bottom: var(--omp-spacing-2) }` (**решение ассистента**: flex `gap` небезопасен на Chromium 53/56 (webOS 4 / Tizen 4) — flex-gap появился в Chromium 84; margin с теми же spacing-токенами визуально идентичен; значения токенов ТЗ §4 сохранены).
- [x] `.omp-splash__logo`: 72×72 px (ТЗ §3 — решение ассистента, mobile-baseline; desktop 96 / TV 144 — Task 1.5; layout-размер вне токенов — комментарий-обоснование по mobile-ТЗ правилу 3).
- [x] `.omp-splash__title`: var(--omp-font-2xl), font-weight 700 — Roboto Bold из шрифтового бандла (**решение владельца, 2026-12-10**; открытый вопрос 7 закрыт, решение 25: splash-заголовок использует Bold 700; токен `--omp-weight-semibold` (600) остаётся определённым в tokens.css, но к заголовку не применяется — комментарий-обоснование в CSS), var(--omp-color-text) (ТЗ §3: размер/цвет по ТЗ; начертание 700 вместо 600 — решение владельца).
- [x] `.omp-splash__tagline`: var(--omp-font-md), var(--omp-color-muted) (ТЗ §3).
- [x] `.omp-splash__version`: position absolute; right/bottom var(--omp-spacing-4); var(--omp-font-xs), var(--omp-color-muted) (ТЗ §3/§4: small-текст в нижнем правом углу).
- [x] `.omp-splash__progress`: кольцо indeterminate-индикатора — трэк прозрачный, дуга var(--omp-color-text) (**решение ассистента**: палитра ТЗ §4 — bg/text/muted + whitelist логотипа; #eeeeee на #101115 — заведомо высокий контраст, ТЗ §5.1); анимация только transform (TV-ТЗ §5.3: анимации только transform/opacity); размер кольца 24 px — layout-исключение с комментарием.
- [x] `.omp-splash__error` (сообщение) и `.omp-splash__retry` (кнопка «Повторить»): **решение ассистента** — ТЗ §4 фиксирует 6 классов + модификатор; состояние ошибки требует именованных элементов; расширение BEM в той же конвенции (`.omp-<block>__<element>`). Кнопка: background var(--omp-color-text), color var(--omp-color-bg), radius var(--omp-radius-pill), padding из spacing-токенов (высота ≥40 px — touch-target, mobile-ТЗ §6), font var(--omp-font-base); кольцо фокуса на `.omp-splash__retry:focus` — outline 2px solid var(--omp-color-active) (**решение ассистента**: focus-ring = токен active — конвенция репозитория, TV-ТЗ §5.3; ограничение палитры ТЗ §4 относится к содержанию splash, focus-ring — состояние интеракции; `:focus`, а не только `:focus-visible` — `:focus-visible` недоступен на Chromium 53/56 (87+); решение 19).
- [x] `.omp-splash--error`: прогресс скрыт, показаны сообщение + retry (ТЗ §3.1).
- [x] `@media (prefers-reduced-motion: reduce)`: `.omp-splash__progress { animation: none }` (статичное кольцо — **решение ассистента**: сохранить все 5 элементов по критерию приёмки 1 вместо скрытия; ТЗ §5.1 допускает «кольцом/точкой либо скрыть — выбрать при вёрстке»), `.omp-splash { transition: none }` (мгновенное снятие — ТЗ §3.1/§5.1). Примечание: Chromium 53/56 (webOS 4 / Tizen 4) запрос игнорируют — деградация в «анимация всегда» (риск 2).
- [x] Ноль инлайн-стилей; все значения через var(--omp-*) кроме документированных layout-исключений (размер логотипа, размер кольца, шрифтовый стек, ширина focus-ring — каждое с комментарием).
- [ ] Verification: `git grep -n "#[0-9a-fA-F]" -- apps/client/src/styles/styles.css` → ноль совпадений (hex только в tokens.css); визуальная проверка в браузере (`pnpm --filter @omp/client dev`). Критерии приёмки ТЗ: #1, #2, #4, #6.

### Task 1.4: Компонент Splash и фазовая логика

**Files:** Create `apps/client/src/components/Splash.tsx`, `apps/client/src/splash/phase.ts`, `apps/client/src/version.ts`.

**Interfaces:**
```ts
export type SplashPhaseState = 'initializing' | 'error' | 'leaving' | 'ready';

export interface SplashPhaseOptions {
  timeoutMs?: number;        // default 10000 (ТЗ §3.1; порог — решение ассистента, владелец передал выбор)
  init: () => Promise<void>; // инициализация фазы 2; инъектируется для тестов и клиентских ТЗ
  onStateChange?: (state: SplashPhaseState) => void;
}

export interface SplashPhase {
  start(): void;
  retry(): void;   // ТЗ §3.1: «Повторить» запускает инициализацию заново
  dispose(): void;
}

export function createSplashPhase(opts: SplashPhaseOptions): SplashPhase;
export function formatVersion(raw: string): string; // «v{semver}» (ТЗ §3)
```

- [x] phase.ts: конечный автомат. `start()` → 'initializing' + таймер timeoutMs (10 с); init resolved → 'leaving' → (затухание 180 мс, либо мгновенно при prefers-reduced-motion через matchMedia — **решение ассистента**: ТЗ §3.1 «при prefers-reduced-motion — мгновенное удаление без анимации») → 'ready'; таймер истёк → 'error'; init rejected → 'error' (**решение ассистента**: ТЗ фиксирует таймаут → ошибка; отказ init — тот же пользовательский сценарий, единое состояние без отдельного UX). `retry()` очищает таймеры, возвращает 'initializing', перезапускает init (критерий приёмки 8). Каждая попытка `start()`/`retry()` получает идентификатор попытки (generation counter / cancellation guard); resolve/reject устаревшей (superseded) попытки игнорируются и не инициируют переходы состояния. `dispose()` — очистка таймеров (нет утечек при unmount).
- [x] version.ts: `__OMP_APP_VERSION__` из vite define (Task 1.1); `formatVersion` → «v» + semver; ноль захардкоженных литералов в компонентах (ТЗ §3).
- [x] Splash.tsx: `role="status"`, `aria-label="OMP. Загрузка"` (ТЗ §5.1); логотип — инлайн-SVG-разметка, вставленная непосредственно в Splash.tsx (**решение владельца, 2026-12-10:** SVG внутри `<img>` не читает CSS-переменные страницы, поэтому Vite-asset-импорт не используется; источник истины — `apps/client/src/assets/logo.svg` (854 байта), файл остаётся в репозитории как бренд-ассет владельца, но в Splash больше не импортируется как `<img>`); заливки — только через токены Penpot (Penpot-first, ТЗ splash §4): play-треугольник (`<path>`, fill + stroke) → `var(--omp-color-logo)` (токен `color.logo` = #E8EAF0, значение равно литералу ассета — рендеринг 1:1 не меняется), контурный `<rect>` (stroke) и 10 перфорационных `<rect>` (fill) → `var(--omp-color-logoAccent)` (НОВЫЙ токен `color.logoAccent` = #F5B700, набор Global, Penpot ID `3f1dcd51-11fe-802e-8009-128f8acd4570`, создан 2026-12-10 по решению владельца — Penpot-first evidence); все цвета логотипа идут через токены — в Splash.tsx ноль hex-литералов, критерий 4 ТЗ splash («ни одного hex вне tokens.css… splash-компонент не дублирует hex-литералы ассета») выполнен полностью, исключение бренд-ассета НЕ применяется и НЕ требуется; `<svg>` с `aria-hidden="true"` + `focusable="false"` (**решение ассистента** сохранено: декоративный элемент, бренд озвучивается меткой контейнера); инлайн-SVG визуально идентичен logo.svg (те же viewBox/формы/координаты, значения токенов = литералам ассета) — evidence критерия 2 («визуальная сверка с logo.svg», Task 3.3) остаётся валидным; `<h1>` «OMP»; слоган точно «Домашний кинотеатр. Пульт - ваш телефон.» (ТЗ §3: формулировка владельца, дефис не тире — пунктуация сохранена как введена); версия — `aria-hidden="true"` (**решение ассистента**: ТЗ §5.1 «номер версии не должен мешать озвучиванию»); прогресс — `aria-hidden`.
- [x] Состояние ошибки: класс `.omp-splash--error`; сообщение «Не удалось загрузить данные» (**подтверждено владельцем, 2026-12-10** — открытый вопрос 3 закрыт, решение 26; текст без данных пользователя, ТЗ §5.2); `<button type="button" class="omp-splash__retry">Повторить</button>`; при входе в ошибку — фокус на кнопку через ref + useEffect (ТЗ §5.1: «фокус автоматически на «Повторить»»; TV — D-pad через focus-ring, desktop — Tab/focus-visible).
- [x] Приватность (ТЗ §5.2, критерий приёмки 5): ноль fetch/XHR/IndexedDB/чтений user data в модулях Splash/phase — только статичный рендер; единственный не-брендовый элемент — версия сборки. Grep: `git grep --untracked -n -E "fetch\(|XMLHttpRequest|indexedDB" -- apps/client/src/components/Splash.tsx apps/client/src/splash/` → ноль совпадений (--untracked: файлы создаются в этой задаче, ещё не в индексе git).
- [x] Reduced-motion: без JS-анимаций; только CSS media-query (Task 1.3) + мгновенное снятие в phase.ts через matchMedia (решение ассистента).
- [x] Шрифты splash-текста (заголовок, слоган, версия, «Повторить», сообщение ошибки): рендер не зависит от успеха загрузки Roboto — резервный стек с кириллицей гарантирует читаемость (критерий 22 ТЗ шрифтов; блок «Шрифтовые ограничения» Плана 1); таймаут 10 с измеряет инициализацию, не загрузку шрифтов (локальные ассеты, без сети); начертание splash-заголовка — Roboto Bold 700 (решение владельца, 2026-12-10; открытый вопрос 7 закрыт, решение 25; см. Task 1.3).
- [ ] Verification: `pnpm --filter @omp/client typecheck`; grep-проверки приватности. Визуальная проверка splash (все 5 элементов, dev server) перенесена в Task 1.5 после интеграции: в этой задаче App.tsx рендерит только placeholder, Splash не смонтирован, поэтому проверить его в dev server невозможно. Критерии приёмки ТЗ: #1, #4, #5, #6, #8.

### Task 1.5: Интеграция в shell, платформенная обработка, версия

**Files:** Modify `apps/client/src/App.tsx`, `apps/client/src/main.tsx`; Create `apps/client/src/styles/desktop.css`, `apps/client/src/styles/tv.css`.

- [x] App.tsx: `<Splash version={...} init={scaffoldInit} />` до состояния 'ready'; `scaffoldInit` — Promise, resolved после первого кадра (requestAnimationFrame) — **решение ассистента**: реальная инициализация фазы 2 (токены/стили, авторизация, профиль, состояние TorrServer — ТЗ §3.1) реализуется задачами клиентских ТЗ; splash даёт шов и от неё не зависит. После ready — placeholder `<main>` (минимальный shell; клиентские ТЗ заменят).
- [x] main.tsx: порядок импорта styles.css → desktop.css → tv.css (**решение ассистента**: единая точка входа; порядок токены → база → платформы; структура файлов — клиентские ТЗ §5.1).
- [x] desktop.css: `[data-omp-platform="desktop"] .omp-splash__logo { width: 96px; height: 96px; }` (ТЗ §3 — решение ассистента: desktop 96×96; комментарий-обоснование).
- [x] tv.css: производные значения с комментариями (TV-ТЗ §5.3 — не токены Penpot): `--omp-tv-font-scale: 1.75`, `--omp-tv-safe: 5%`; `[data-omp-platform="tv"] .omp-splash__logo { width: 144px; height: 144px; }` (ТЗ §3: 10-foot); padding контейнера splash var(--omp-tv-safe) на TV (safe zone 5% — критерий приёмки 10); типографика TV через --omp-tv-font-scale. Отдельное смещение версии на TV: `[data-omp-platform="tv"] .omp-splash__version { right: var(--omp-tv-safe); bottom: var(--omp-tv-safe); }` — `.omp-splash` имеет position:fixed и является containing block, поэтому процентные смещения резолвятся от вьюпорта (safe zone 5%, критерий приёмки 10).
- [x] Версия: «v{semver}» из build-define; критерий приёмки 7 — значение соответствует версии сборки.
- [ ] Verification: `pnpm --filter @omp/client build` → PASS; визуальная проверка splash в dev server: все 5 элементов рендерятся — для проверки временно подставить pending-инициализатор (Promise без resolve) и временно увеличить таймаут фазы (timeoutMs; по умолчанию 10 с, по истечении которого фаза входит в 'error' и скрывает индикатор прогресса), чтобы splash оставался в состоянии 'initializing' всю проверку; после проверки вернуть оба временных изменения (scaffoldInit и timeoutMs); ручная проверка: `?platform=desktop` / `?platform=tv` — размеры логотипа 96/144, TV safe zone; root `pnpm lint && pnpm build` → PASS (`pnpm test` на этом шаге не выполняем: юнит-тесты @omp/client создаются в Task 1.6, а `vitest run` без тестов завершается ошибкой; полный прогон тестов — Task 1.6). Критерии приёмки ТЗ: #1, #2, #7, #10 (частично; полный TV-чек — на устройстве, Task 3.3).

### Task 1.6: Юнит-тесты фазовой логики

**Files:** Create `apps/client/src/splash/phase.test.ts`, `apps/client/src/version.test.ts`.

- [x] **Решение владельца, 2026-12-10 (открытый вопрос 4 закрыт, решение 27):** никаких новых зависимостей — vitest-тесты логики (fake timers) + grep-проверки CSS/классов + ручной чеклист по 10 критериям приёмки (Task 3.3); @testing-library/preact и happy-dom НЕ вводятся (в репозитории нет прецедента jsdom/happy-dom — tests/integration — чистый vitest). DOM-критерии (классы, aria, фокус) проверяются grep + ручным чеклистом (Task 3.3); логические — юнит-тесты с fake timers.
- [x] phase.test.ts (vitest fake timers): init resolved до 10 с → 'ready' (через 'leaving'); нет ответа 10 с → 'error' (критерий приёмки 8); `retry()` после ошибки → 'initializing' + новый таймер + init вызван повторно; init rejected → 'error'; `dispose()` отменяет таймер (после dispose нет переходов состояния); параметр timeoutMs соблюдается (например, 500 мс); поздний resolve устаревшей попытки (таймаут истёк, запущена повторная попытка, новый init ещё не завершён) → без переходов состояния; поздний reject устаревшей попытки → игнорируется, состояние 'error' не наступает.
- [x] version.test.ts: formatVersion('1.0.0') → 'v1.0.0'; формат «v» + semver (regex).
- [x] Run: `pnpm --filter @omp/client test` → PASS. Критерий приёмки ТЗ: #8.

## План 2 — Нативные слои (технические спецификации; скаффолды пусты)

**Общая пометка:** `apps/android`, `apps/ios`, `apps/desktop`, `apps/tv` содержат только README.md (факт 2 «Установленных фактов»). Задачи плана — исполнимые спецификации: пути файлов, координаты зависимостей, значения конфигов, минимальные версии. Создание нативного тулчейна (Gradle/Xcode/Tauri-проект) — отдельная host-задача по клиентским ТЗ (Phase 2+); выдумывать версии тулчейнов запрещено (не зафиксированы в репозитории). До появления скаффолдов критерий приёмки 9 проверяется на устройстве по чеклисту (Task 3.3) и не может считаться выполненным «по умолчанию».

### Task 2.1: Android — SplashScreen API (нативный слой запуска)

**Files (создаются при появлении host-скаффолда):** `apps/android/app/src/main/res/values/themes.xml`, `apps/android/app/src/main/res/drawable/omp_splash_logo.xml`, `apps/android/app/src/main/AndroidManifest.xml` (тема), Activity (выход из splash-анимации).

- [x] Зависимость: `androidx.core:core-splashscreen` (стабильная ветка 1.x; точная версия фиксируется при реализации) — ТЗ §2.1.
- [x] Тема: parent Theme.SplashScreen; `windowSplashScreenBackground` = #101115 (зеркало --omp-color-bg: нативный слой не потребляет CSS-переменные — значение дублируется с комментарием «источник: tokens.css»; риск 3); `windowSplashScreenAnimatedIcon` = vector drawable логотипа из `apps/client/src/assets/logo.svg` (существующий бренд, новый дизайн запрещён — ТЗ §3); postSplashScreenTheme → тема приложения.
- [x] Выход: `setKeepOnScreenCondition` удерживает splash до сигнала готовности WebView (bridge), затем условие снимается → exit-анимация → splash удаляется через `setOnExitAnimationListener` / `SplashScreenView.remove()` — ТЗ §2.1: слой закрывает разрыв до инициализации UI.
- [x] Минимальные версии (ТЗ §2.2, решение владельца 2026-12-09): Android 12+ (API 31) Phone; Android 8+ (API 26) TV-приставки — те же слои (правило устройств ТЗ §2.2).
- [x] Примечание Android 12+: системный splash налагает собственную анимацию — compat-библиотека + windowSplashScreenBackground закрывают белую вспышку (критерий приёмки 9).
- [ ] Verification: ревью спецификации против ТЗ §2.1/§2.2; на устройстве (после скаффолда): запись холодного запуска — нет белого кадра (критерий приёмки 9), чеклист Task 3.3.

### Task 2.2: iOS — LaunchScreen (статичный, нативный слой)

**Files (при появлении скаффолда):** `apps/ios/.../LaunchScreen.storyboard` (или эквивалент), image asset логотипа.

- [x] LaunchScreen: фон #101115 (зеркало --omp-color-bg, то же примечание о синхронизации, что в Task 2.1); логотип по центру (asset из logo.svg); статичный — системное ограничение: системный launch screen не анимируется и не содержит индикаторов (ТЗ §2.1/§3.1 фаза 1).
- [x] Минимальная версия: iOS 16+ («не меньше 16» — ТЗ §2.2, решение владельца).
- [x] Фаза 1 (cold start) показывает только нативный слой; фаза 2 и все 5 элементов — in-UI splash (shared-компонент, Task 1.4).
- [x] Шрифты (ТЗ шрифтов `docs/superpowers/specs/2026-12-09-tz-fonts.md`, п.2 — iOS включён решением владельца 2026-12-09): Roboto 400/500/700 в бандле iOS-приложения (Info.plist `UIAppFonts`) — указание владельца 2026-12-09; тот же запрет сетевых загрузок (п.3/18); fallback с поддержкой кириллицы (п.9); shared-UI (WebView) получает шрифты из веб-бандла apps/client; верификация рендеринга кириллицы/латиницы на iOS 16+ (критерии 12/13/18/22 ТЗ шрифтов) — device-шаг Task 3.3.
- [ ] Verification: ревью спецификации; на устройстве после скаффолда: нет белой вспышки между запуском ОС и in-UI splash (критерий приёмки 9); рендеринг шрифтов на iOS 16+ (критерии 12/13/18/22 ТЗ шрифтов).

### Task 2.3: Desktop — фон окна Tauri (против белой вспышки)

**Files (при появлении скаффолда):** `apps/desktop/src-tauri/tauri.conf.json`.

- [x] Фон окна = #101115 (зеркало --omp-color-bg): конфигурация окна Tauri 2 (`backgroundColor`, hex) — **решение ассистента**: точный механизм уточняется при реализации (если backgroundColor недоступен на платформе — fallback: прозрачное окно + фон body из styles.css, Task 1.3).
- [x] In-UI splash — единственный UI-слой на desktop (ТЗ §2.1/§5).
- [x] Минимальная версия: Windows 11 (ТЗ §2.2, решение владельца); macOS/Linux не заданы — примечание без блокировки (ТЗ §2.2/§8.1).
- [x] Скаффолд-состояние: apps/desktop — только README.md; Tauri runtime не реализован (desktop-ТЗ §8).
- [ ] Verification: ревью спецификации; ручной тест на Windows 11 (VM): запись холодного запуска — нет белой вспышки; минимальная версия Win11 зафиксирована.

### Task 2.4: TV — только in-UI splash (нативного слоя нет)

**Files:** покрыто Tasks 1.3–1.5 (styles.css, tv.css, Splash.tsx); `apps/tv` — скаффолд-состояние (только README.md).

**Основание:** ТЗ splash §2.1/§5 + блоки владельца «OMP v.2 — LG webOS 4.0» (89 пунктов) и «OMP v.2 — Samsung Tizen 4.0» (143 пункта), владелец 2026-12-09 (будет Приложением A splash-ТЗ): webOS 4.0 пункты 23–32 (интерфейс), Tizen 4.0 пункты 28–41 (интерфейс), блоки производительности (webOS 62–69, Tizen 94–104), уточнение Tizen-блока (Chromium M56).

- [x] TV — только shared in-UI splash (ТЗ §2.1/§5): нативного слоя нет; начало — запуск Web App, конец — готовность первого интерактивного экрана.
- [x] Safe zone 5%: padding var(--omp-tv-safe) (tv.css, Task 1.5) — критерий приёмки 10; кросс-маппинг: webOS 30 (читаемость с 2–3 м), Tizen 37/39 (читаемость, корректное масштабирование 1920×1080/3840×2160).
- [x] Состояние ошибки: D-pad-фокус на «Повторить» (focus-ring; Task 1.4) — критерий приёмки 10; кросс-маппинг: webOS 24/25/27/28 (пульт, D-pad, выделение активного элемента, предсказуемый фокус), Tizen 29/30/34/35; splash вне состояния ошибки неинтерактивен (фокусируемых элементов нет).
- [x] Типографика TV: --omp-tv-font-scale 1.75 (tv.css; TV-ТЗ §5.3).
- [x] Минимизация тяжёлых анимаций: webOS 31 / Tizen 40 усиливают ТЗ splash §5.1 (reduced-motion) и TV-ТЗ §5.3 (анимации только transform/opacity): спиннер — одна CSS-анимация на transform; reduced-motion — статичное кольцо (решение 6).
- [x] Шрифты на ТВ (ТЗ шрифтов, критерий 20): проверка отображения Roboto/кириллицы на физических устройствах LG webOS 4.x / Samsung Tizen 4.x — отложенная device-верификация (Task 3.3); результаты не выдумываются.
- [x] Ограниченные ресурсы (webOS 5/62–69, Tizen 5/94–104): ноль JS-таймеров в splash (спиннер CSS-only), один небольшой SVG, без code splitting (Task 1.1); dispose() освобождает таймеры (Task 1.4).
- [x] Минимальные версии: Tizen 4+ / webOS 4+ (ТЗ §2.2); базовые движки Chromium 56 (Tizen 4.0 — уточнение владельца) и Chromium 53 (webOS 4.0): см. блоки «TV-ограничения совместимости» и «Шрифтовые ограничения» Плана 1.
- [x] **Toolchain scope (решение 17):** полные пайплайны упаковки ТВ — работа TV-client-phase, не задачи splash: webOS — CLI, appinfo.json, IPK, Developer Mode, ares-install/launch/inspect (пункты 53–61); Tizen — Tizen Studio/CLI, config.xml, подписание, WGT, SDB, Seller Office (пункты 80–93, 143). Splash-артефакты toolchain-agnostic. Документация совместимости (WEBOS-4-COMPATIBILITY.md — пункты 83–89; TIZEN-4-COMPATIBILITY.md — пункты 128–137) — будущая работа, трекается в задачах TV-клиента, не в этом плане.
- [ ] Verification: ревью спецификации; на TV-устройстве/эмуляторе после скаффолда apps/tv: safe zone, D-pad-фокус на «Повторить» (критерий приёмки 10), шрифты/кириллица (критерий 20 ТЗ шрифтов), чеклист Task 3.3; совместимость Preact на реальном ТВ (Tizen 17) — не выдумывать результаты.

## План 3 — Приёмочная верификация и CI

### Task 3.1: Матрица критериев приёмки (ТЗ §6)

- [x] Сопоставить каждый из 10 критериев приёмки ТЗ splash §6 с методом проверки и evidence; матрица — ниже; приложить к описанию PR.

### Task 3.2: CI

- [x] `node tools/ci/architecture-checks.mjs` → «All architecture checks passed» (этот план — UTF-8 без BOM, проверка 2; никаких новых top-level каталогов; ADR не затрагиваются).
- [x] `pnpm lint && pnpm build && pnpm test` → PASS (CI job `test`; после Task 1.1 apps/client включён в `pnpm -r`).
- [x] Никаких новых зависимостей сверх обоснованной таблицы Task 1.1 (preact, @preact/preset-vite, vite; typescript/vitest — существующие root-зависимости).
- [x] Никакого ослабления CI/lint/тестов/ревью (root AGENTS.md); новых CI-джобов не требуется.

### Task 3.3: Ручной чеклист с требованиями к evidence

Конвенция evidence (прецедент репозитория — Verification Matrix плана TorrServer): скриншоты с датой и платформой, записи холодного запуска, вывод grep в описании PR. Пункты, требующие устройств, — отложены явно и не считаются выполненными без evidence.

**Статус device-верификации (владелец, 2026-12-10):** физические ТВ доступны для device-верификации; модели/прошивки ТВ — уточняются у владельца (единственный оставшийся pending input; senior передаст). TV-конфигурация сборки остаётся prerequisite TV-client-phase (решение 17; открытый вопрос 6 закрыт частично).

- [ ] Критерий 1: запуск каждого клиента (в пределах доступных скаффолдов) — 5 элементов до готовности первого экрана, затем снятие. Evidence: скриншот/запись.
- [ ] Критерий 2: логотип — существующий SVG, цвет --omp-color-logo, центрирование по обеим осям. Evidence: визуальная сверка с logo.svg.
- [ ] Критерий 3: токен Penpot ДО кода — evidence Task 0.1 + порядок в git-истории (Penpot → tokens.css → styles.css).
- [ ] Критерий 4: ноль hex вне tokens.css, ноль `style=`/inline-CSS — вывод grep (команды Tasks 1.3/1.4) в PR.
- [ ] Критерий 5: ноль данных пользователей/профилей/контента — код-ревью + скриншоты до авторизации.
- [ ] Критерий 6: prefers-reduced-motion — эмуляция в devtools браузера: ни одной анимации, мгновенное снятие. Evidence: скриншот + запись.
- [ ] Критерий 7: версия = версия сборки, формат «v{semver}» — визуальная сверка с package.json.
- [ ] Критерий 8: таймаут 10 с → ошибка + «Повторить»; повторная попытка запускает инициализацию заново — юнит-тесты (Task 1.6) + ручной прогон с инжектированным медленным init.
- [ ] Критерий 9: нет белой вспышки Android/iOS — ОТЛОЖЕНО: на устройствах после host-скаффолдов (Tasks 2.1/2.2); запись холодного запуска.
- [ ] Критерий 10: TV safe zone 5% + фокус на «Повторить» — ОТЛОЖЕНО: на TV-устройстве/эмуляторе после скаффолда apps/tv (Task 2.4); запись.
- [ ] TV-совместимость CSS/JS (блоки владельца, будет Приложением A splash-ТЗ; webOS 7–14, Tizen 9–17): аудит CSS-классов splash — отсутствие `gap`/`inset`/`:focus-visible`/`clamp`/`aspect-ratio`; аудит dist-бандла — отсутствие нетранспилированных `?.`/`??` (сборка с TV-таргетом, Task 1.1); вывод grep в PR. Совместимость Preact на реальном ТВ — ОТЛОЖЕНО (Tizen 17, webOS 82): evidence с реального устройства; результаты не выдумываются.
- [ ] Шрифты (ТЗ шрифтов `docs/superpowers/specs/2026-12-09-tz-fonts.md`, критерии 11–22 в splash-объёме): начертания 400/500/700 визуально различимы (15); кириллица слогана/«Повторить» без tofu и пропусков (12/13); ноль ошибок загрузки шрифтов в консоли (19); загрузка без интернета — devtools offline + grep @font-face только на локальные пути (18/п.3); рендер после перезапуска приложения (21); читаемость при недоступности Roboto — блокировка файла шрифта в devtools, резервный стек рендерит кириллицу (22); iOS 16+ — Roboto в бандле приложения (UIAppFonts) и в веб-бандле, те же правила без сети (решение владельца 2026-12-09); WOFF2 — только при подтверждённой совместимости с Chromium 53/56 (п.6; результаты верификации не выдумываются); физ. устройства LG webOS 4.x / Samsung Tizen 4.x (20) — ОТЛОЖЕНО, evidence с устройств.

### Task 3.4: Документация

- [x] Поведение splash описано в owner-confirmed ТЗ. Обновить `docs/knowledge/10-UX/UI Principles.md` — абзац о загрузочном состоянии (splash) по правилу репозитория «изменения поведения сопровождаются обновлением документации»; согласовать с документарным workstream (docs PR), чтобы не конфликтовать.
- [x] Минимальные версии платформ и правила устройств в docs/knowledge уже зафиксированы решением владельца в ТЗ splash §2.2 — этот план их не меняет; при появлении macOS/Linux — зафиксировать версии при появлении платформы (примечание ТЗ §8.1, без блокировки).

## Verification Matrix

| Проверка | Команда / метод | Ожидание | Критерии ТЗ |
|---|---|---|---|
| Токен Penpot | Penpot MCP read / скриншот UI | color.logo #e8eaf0 в наборе Global — **выполнено 2026-12-10** (token ID `3f1dcd51-11fe-802e-8009-1270f94931de`; evidence в Task 0.1) | 2, 3 |
| tokens.css | `git grep -c -- "--omp-" -- apps/client/src/styles/tokens.css` | 32 переменных, #e8eaf0 (color.logo) и --omp-color-logoAccent присутствуют | 2, 3, 4 |
| Hex вне tokens.css | `git grep --untracked -n "#[0-9a-fA-F]" -- apps/client/src/styles/styles.css apps/client/src/styles/desktop.css apps/client/src/styles/tv.css` | ноль совпадений | 4 |
| Инлайн-стили | `git grep -n "style=" -- apps/client/src/components apps/client/src/*.tsx` | ноль совпадений | 4 |
| Сеть/user data в splash | `git grep --untracked -n -E -e "fetch\(" -e "XMLHttpRequest" -e "indexedDB" -- apps/client/src/components/Splash.tsx apps/client/src/splash/` + код-ревью | ноль совпадений | 5 |
| Фазовая логика | `pnpm --filter @omp/client test` | PASS | 8 |
| Формат версии | version.test.ts + визуальная сверка | «v{semver}» = версия сборки | 7 |
| Сборка/линт/тесты | `pnpm lint && pnpm build && pnpm test` | PASS | фундамент |
| Архитектурные проверки | `node tools/ci/architecture-checks.mjs` | All architecture checks passed | CI |
| Reduced-motion | эмуляция devtools (ручной) | ни одной анимации, мгновенное снятие | 6 |
| Белая вспышка (Android/iOS) | устройство после host-скаффолда (отложено) | нет белого кадра | 9 |
| TV safe zone / фокус | TV-устройство/эмулятор после скаффолда (отложено) | safe zone 5%; фокус на «Повторить» | 10 |
| Аудит CSS-фич (Chromium 53/56) | grep `gap`/`inset`/`:focus-visible`/`clamp`/`aspect-ratio` в классах splash | ноль совпадений | TV-совместимость (Прил. A) |
| Транспилированный бандл | сборка с TV-таргетом + grep dist на `?.`/`??` | нет нетранспилированного синтаксиса | TV-совместимость |
| Preact на реальном ТВ | реальное устройство (отложено) | splash работает; evidence записан | TV-совместимость |
| Шрифты splash-текста | визуальная проверка + devtools offline + grep @font-face + iOS UIAppFonts | 400/500/700 различимы; кириллица без tofu; ноль ошибок консоли; только локальные пути; fallback читабелен | ТЗ шрифтов 11–22 |

## Risks

1. **Гейт Penpot** — Tasks 1.2+ заблокированы до проверки Task 0.1; исполнитель — агент через Penpot MCP (решение владельца, 2026-12-10; открытый вопрос 1 закрыт); гейт сохраняется. **Гейт выполнен (2026-12-10):** токен `color.logo` = #E8EAF0 создан и верифицирован через Penpot MCP (token ID `3f1dcd51-11fe-802e-8009-1270f94931de` — evidence в Task 0.1); Tasks 1.2+ разблокированы.
2. **Chromium 53/56 (webOS 4 / Tizen 4)** — недоступны flex-gap (84+), `inset` (87+), `:focus-visible` (87+), `clamp()` (79+); `prefers-reduced-motion` (74+) игнорируется; ES modules не поддерживаются (Chrome 61+) — дефолтный ESM-вывод Vite несовместим с TV-движками. Митигация: базовые классы построены без этих возможностей (margin вместо gap, явные top/right/bottom/left, кольцо фокуса через `:focus`); TV-конфигурация сборки — работа TV-client-phase (решение 17, открытый вопрос 6); деградация «анимация всегда» задокументирована; проверка на прошивке — после появления apps/tv.
3. **Дублирование цвета в нативных слоях** (#101115 в Android-теме/iOS/Tauri против tokens.css) — риск рассинхронизации при смене палитры; митигация: комментарии «источник: tokens.css»; палитра зафиксирована ТЗ и меняется редко.
4. **logo.svg untracked** — **СНЯТ (владелец, 2026-12-10; открытый вопрос 2 закрыт):** ассет включён в PR #10 (commit 77895eb); после мержа PR #10 файл в репозитории и CI-сборка apps/client не блокируется; локальная untracked-копия — состояние working-tree.
5. **Конфликт скаффолда** — бутстрап apps/client может разойтись со структурой клиентских ТЗ Phase 2+; митигация: план строго следует структуре файлов клиентских ТЗ §5.1.
6. **Критерий 9 не верифицируем без устройств** — отложенный чеклист с требованием evidence; без записи холодного запуска критерий не считается выполненным (root AGENTS.md: не выдумывать результаты проверок устройств).
7. **Источник версии на mobile** — ТЗ §3: нативный слой передаёт версию в UI; на этапе скаффолдов — build-time значение; bridge появится с хостами (Phase 2+); задокументировано в Task 1.4.
8. **CI --frozen-lockfile** — изменение pnpm-workspace.yaml требует обновления pnpm-lock.yaml (`pnpm install`) в том же PR.
9. **Preact на Chromium 53/56** — пункт 17 Tizen-блока владельца требует проверки на реальном телевизоре; результаты не выдумываются; отложенная device-верификация с evidence (Task 3.3).
10. **Шрифты на старых движках** — `font-display` не поддерживается Chromium 53/56 (67+): игнорируется, дефолтное поведение; WOFF2-совместимость требует подтверждения по правилу владельца (ТЗ шрифтов п.6); спор 600 vs 400/500/700 закрыт решением владельца (2026-12-10): splash-заголовок — Roboto Bold 700 из бандла (решение 25); визуальный результат проверить на реальных устройствах.

## Открытые вопросы (владелец)

1. **Исполнение Task 0.1:** Penpot MCP (доступен в агентном окружении) или владелец вручную в UI Penpot? Гейт для всех кодовых шагов (Penpot-first). — **RESOLVED (владелец, 2026-12-10):** «Через Penpot MCP» — агент создаёт токен `color.logo` = #e8eaf0 в наборе Global через Penpot MCP и прикладывает evidence (ID токена / ссылку на скриншот) к плану; гейт-семантика сохранена (решение 24).
2. **Коммит `apps/client/src/assets/logo.svg`:** файл untracked (ТЗ §3: «решение о коммите — отдельный шаг вне объёма ТЗ»). Без коммита CI-сборка apps/client падает. Подтвердить коммит в этом workstream? — **RESOLVED (владелец, 2026-12-10):** ассет включён в PR #10 (commit 77895eb, файл `apps/client/src/assets/logo.svg` — сверено в diff PR); после мержа PR #10 ассет в репозитории; действий от владельца не требуется.
3. **Текст сообщения об ошибке:** черновик «Не удалось загрузить данные» (решение ассистента); ТЗ фиксирует только кнопку «Повторить». Подтвердить формулировку или дать свою. — **RESOLVED (владелец, 2026-12-10):** формулировка «Не удалось загрузить данные» + кнопка «Повторить» подтверждены (решение 26).
4. **DOM-тесты:** план покрывает логику vitest-тестами (в репозитории нет DOM-инфраструктуры). Нужны ли component-тесты (@testing-library/preact + happy-dom — новая зависимость, потребует обоснования) или достаточно grep + ручного чеклиста? — **RESOLVED (владелец, 2026-12-10):** никаких новых зависимостей — vitest-тесты логики + grep-проверки CSS/классов + ручной чеклист по 10 критериям приёмки; @testing-library/preact и happy-dom не вводятся (решение 27).
5. **Источник версии:** подтвердить цепочку «build-time значение сейчас → нативный bridge в Phase 2+» (ТЗ §3 допускает build-time для TV/desktop; на mobile нативный слой передаёт версию, когда хосты появятся). — **RESOLVED (владелец, 2026-12-10):** цепочка подтверждена.
6. **TV-конфигурация сборки и device-верификация:** дефолтный ESM-вывод Vite несовместим с Chromium 53/56 (ES modules с Chrome 61); кто и когда предоставляет TV-конфигурацию сборки (classic script/IIFE или plugin-legacy — TV-client-phase) и какие TV-устройства/эмуляторы с Developer Mode (webOS 58) / SDB (Tizen 90) доступны для проверки splash на реальных ТВ (Preact — Tizen 17; шрифты — критерий 20 ТЗ шрифтов)? — **RESOLVED ЧАСТИЧНО (владелец, 2026-12-10):** физические ТВ доступны для device-верификации; модели/прошивки ТВ — уточняются у владельца (единственный оставшийся pending input; senior передаст). TV-конфигурация сборки остаётся prerequisite TV-client-phase (решение 17); device-задача сохранена (Task 2.4/3.3).
7. **Начертание 600 splash-заголовка:** splash TZ §3 задаёт `--omp-weight-semibold` (600) для названия «OMP», ТЗ шрифтов п.4 бандлит 400/500/700. Варианты: (a) добавить Roboto 600 в бандл (отклонение от ТЗ шрифтов); (b) название на Bold 700 (отклонение от splash TZ §3); (c) оставить 600 — CSS-резолвинг к ближайшему бандл-начертанию (спецификацией → 700; проверить на реальных устройствах); (d) обновление токена splash TZ. Требуется решение владельца; до него классы используют токены splash TZ. — **RESOLVED (владелец, 2026-12-10):** вариант (b) — «Заголовок - Bold 700»: splash-заголовок рендерится Roboto Bold 700 (уже в бандле); токен `--omp-weight-semibold` (600) остаётся определённым, но заголовок использует 700 (решение 25; Task 1.3).

## Решения ассистента (реестр)

| # | Решение | Обоснование |
|---|---|---|
| 1 | Минимальный shell apps/client в этом плане (package.json, Vite, Preact; splash — первый компонент) | Без запускаемого shell критерии приёмки 1–8 не верифицируемы; стек зафиксирован клиентскими ТЗ; минимальный = без роутера/экранов; клиентские ТЗ Phase 2+ строятся поверх |
| 2 | tokens.css создаётся сразу со всеми 30+2 токенами | Значения зафиксированы mobile-ТЗ §5.4 (не выдумываются); splash использует большинство; исключает переделку |
| 3 | Отступы стека через margin, а не flex gap | Chromium 56 (Tizen 4): flex-gap с Chromium 84; margin с теми же spacing-токенами визуально идентичен |
| 4 | Платформенный гейт: `?platform=` → `html[data-omp-platform]`, default mobile; оверрайды в desktop.css/tv.css | Один бандл без форков шаблонов (критерии клиентских ТЗ); хосты смогут переопределять через bridge в Phase 2+ |
| 5 | Версия: build-time `__OMP_APP_VERSION__` из apps/client/package.json; bridge-контракт задокументирован | ТЗ §3: build-time для TV/desktop допустим; хостов ещё нет; ноль литералов в компонентах; цепочка подтверждена владельцем 2026-12-10 (открытый вопрос 5 закрыт) |
| 6 | Reduced-motion: статичное кольцо вместо скрытия индикатора | Критерий приёмки 1 (5 элементов); ТЗ §5.1 допускает выбор при вёрстке |
| 7 | Логотип и версия aria-hidden; container role="status" aria-label «OMP. Загрузка» | ТЗ §5.1: «номер версии не должен мешать озвучиванию»; бренд озвучивается меткой контейнера |
| 8 | Отказ init → то же состояние 'error', что и таймаут | ТЗ фиксирует таймаут → ошибка; отказ init — тот же сценарий пользователя; единое состояние |
| 9 | Затухание 180 мс | ТЗ §3.1: предел ≤200 мс |
| 10 | Без DOM-тест-инфраструктуры; логика — vitest fake timers, DOM — grep + ручной чеклист | Нет прецедента jsdom/happy-dom в репозитории; DOM splash тривиален (статичные классы); подтверждено решением владельца 2026-12-10 (пункт 27) |
| 11 | Пакет @omp/client; регистрация apps/* в pnpm-workspace | Конвенция репозитория (scope @omp/*); покрытие CI (`pnpm -r`) |
| 12 | Нативные слои — спецификации, а не код | Скаффолды пусты; версии тулчейнов не зафиксированы в репозитории — выдумывать запрещено (root AGENTS.md) |
| 13 | Дуга спиннера --omp-color-text; focus-ring --omp-color-active | Палитра ТЗ §4 (bg/text/muted + логотип) — для содержания; focus-ring — конвенция репозитория (TV-ТЗ §5.3), состояние интеракции |
| 14 | Классы ошибки: .omp-splash__error / .omp-splash__retry | ТЗ фиксирует 6 классов + модификатор; состояние ошибки требует именованных элементов; расширение BEM в той же конвенции |
| 15 | Черновик сообщения об ошибке «Не удалось загрузить данные» | ТЗ не фиксирует текст; помечено для владельца (открытый вопрос 3); подтверждено владельцем 2026-12-10 (пункт 26) |
| 16 | Базовые правила body в styles.css (margin, фон/цвет из переменных) | Минимальная гигиена shell; исключает белый фон до отрисовки splash |
| 17 | ТВ-тулчейн упаковки (IPK/WGT, ares/Tizen Studio, подписание, Seller Office) вне объёма splash | Блоки владельца относят сборку к платформенным конфигурациям (webOS 19/53–61, Tizen 22/80–93/143); splash-артефакты toolchain-agnostic; трекается как работа TV-client-phase + открытый вопрос 6 |
| 18 | Chromium 53 — общий baseline для всего shared-кода splash | webOS 4.0 (Chromium 53) ниже Tizen 4.0 (Chromium 56, уточнение владельца); shared-код должен удовлетворять общему знаменателю |
| 19 | Кольцо фокуса «Повторить» через `:focus` (не только `:focus-visible`) | `:focus-visible` недоступен на Chromium 53/56 (87+); `:focus` работает на ТВ-движках и на клавиатуре desktop |
| 20 | Шрифты: `apps/client/src/assets/fonts/`, @font-face в styles.css, family 'Roboto' 400/500/700 | Структура файлов клиентских ТЗ §5.1 (styles.css — все классы; новых файлов структуры не вводим); Vite бандлит ассеты в dist; ноль сетевых загрузок (ТЗ шрифтов п.3/18); вынос в fonts.css — follow-up при росте объёма |
| 21 | `font-display: swap` как прогрессивное улучшение | На Chromium 53/56 игнорируется (67+) — дефолтное поведение; на современных движках предотвращает блокировку текста; splash не зависит от успеха загрузки шрифта (критерий 22 ТЗ шрифтов) |
| 22 | Резервный стек с кириллицей ('Segoe UI'/system-ui/sans-serif + комментарий) | ТЗ шрифтов п.9; гарантирует читаемость при недоступности Roboto (критерий 22); системные шрифты — не обязательная зависимость (п.7) |
| 23 | Начертание splash-заголовка до решения вопроса 7 — токен splash TZ (600) | splash TZ owner-confirmed; ТЗ шрифтов не отменяет splash TZ; конфликт зафиксирован как открытый вопрос, а не решён в обход (позже закрыт решением владельца 2026-12-10 — см. пункт 25) |
| 24 | Task 0.1 исполняет агент через Penpot MCP — **решение владельца, 2026-12-10** (открытый вопрос 1 закрыт) | Evidence — ID токена / ссылка на скриншот, приложенные к плану; гейт Penpot-first сохранён для всех кодовых шагов; **гейт выполнен 2026-12-10** — токен `color.logo` = #E8EAF0 (token ID `3f1dcd51-11fe-802e-8009-1270f94931de`, набор Global, evidence в Task 0.1) |
| 25 | Splash-заголовок «OMP» — Roboto Bold 700 — **решение владельца, 2026-12-10** (открытый вопрос 7 закрыт) | 700 уже в шрифтовом бандле (ТЗ шрифтов п.4); токен `--omp-weight-semibold` (600) остаётся определённым в tokens.css, но splash-заголовок использует 700; supersede пункта 23 |
| 26 | Текст ошибки «Не удалось загрузить данные» + кнопка «Повторить» — **подтверждено владельцем, 2026-12-10** (открытый вопрос 3 закрыт) | Черновик решения ассистента (пункт 15) подтверждён владельцем без правок |
| 27 | Никаких новых тест-зависимостей — **решение владельца, 2026-12-10** (открытый вопрос 4 закрыт) | vitest-тесты логики + grep-проверки CSS/классов + ручной чеклист по 10 критериям приёмки; @testing-library/preact и happy-dom не вводятся (подтверждает пункт 10) |

## Non-goals

- Motion-дизайн / секвенции анимации splash (ТЗ §7 — отдельная дизайн-задача).
- Маркетинговый контент, промо-блоки, A/B-варианты splash (ТЗ §7).
- Web-клиент (решение владельца 2026-12-09; ТЗ §2/§7).
- Экраны каталога/онбординга и реальная инициализация фазы 2 (авторизация, профили, TorrServer) — объём клиентских ТЗ, Phase 2+.
- Создание тулчейнов нативных хостов (Gradle/Xcode/Tauri/Web App проекты) — отдельные host-задачи; план даёт спецификации.
- Коммит logo.svg — не задача плана: ассет включён в PR #10 (commit 77895eb; решение владельца, 2026-12-10; открытый вопрос 2 закрыт).
- DOM-тест-инфраструктура — не вводится (решение владельца, 2026-12-10; открытый вопрос 4 закрыт; решение 27).
- Determinate-прогресс (проценты/полоса) на splash — не используется (ТЗ §3.1).
- ТВ-пайплайны упаковки (IPK/WGT, ares/Tizen Studio, подписание, Seller Office) — работа TV-client-phase (решение 17).
- WEBOS-4-COMPATIBILITY.md / TIZEN-4-COMPATIBILITY.md и списки совместимости библиотек — будущая работа задач TV-клиента (блоки владельца webOS 83–89, Tizen 128–137).
- Полное внедрение ТЗ шрифтов по приложению (экраны каталога, все начертания включая 500) — splash-объём: шрифтовая база + splash-текст; остальное — задачи ТЗ шрифтов.

## Связанные документы

- ТЗ splash (owner-confirmed): `docs/superpowers/specs/2026-12-09-tz-splash-screen.md`
- ТЗ клиентов: `docs/superpowers/specs/2026-12-09-tz-client-mobile.md`, `2026-12-09-tz-client-desktop.md`, `2026-12-09-tz-client-tv.md`
- Спек дизайна (бренд: логотип, палитра, whitelist): `docs/superpowers/specs/2026-12-08-tmdb-catalog-android-design.md`
- Платформы: `docs/knowledge/05-Platforms/Platform Strategy.md`, `Mobile and Desktop.md`, `TV Platforms.md`
- UX: `docs/knowledge/10-UX/UI Principles.md`; ADR-020 (профили/приватность)
- Блоки владельца TV (владелец, 2026-12-09, будет Приложением A splash-ТЗ): «Требования к разработке OMP v.2 для LG webOS 4.0» (89 пунктов), «Требования к разработке OMP v.2 для Samsung Tizen 4.0» (143 пункта)
- ТЗ шрифтов (владелец, 2026-12-09): `docs/superpowers/specs/2026-12-09-tz-fonts.md` (iOS включён в список платформ решением владельца 2026-12-09)
- Прецедент структуры плана: `docs/superpowers/plans/2026-12-08-torrserver-userdata-sync.md`
