# TMDB Catalog — Android Phone Mockup Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Сгенерировать в Penpot (файл «Новый файл 1», страница «Page 1») четыре mid-fi макета экрана каталога контента TMDB под Android-телефон 360×800 dp: Default, Loading, Empty, Error.

**Architecture:** Последовательные батчи `tools.penpot.execute_code` с явным `sessionId`; общее состояние (палитра, фабрики фигур) живёт в `storage` плагина; после каждого батча — структурный read-back зонд (модель text-only, пиксельных проверок нет).

**Tech Stack:** Penpot Plugin API (`penpot.createBoard/createRectangle/createEllipse/createText`, flex/grid layouts, `penpotUtils`), Penpot MCP (SaaS, OpenCode Code Mode).

**Spec:** `docs/superpowers/specs/2026-12-08-tmdb-catalog-android-design.md`

## Global Constraints

- Все вызовы `execute_code` передают `sessionId: "luhuopj33x"` (quirk SaaS-билда, автовыбор сессии не работает). При `ReferenceError: Unknown identifier 'penpot'` сессия недействительна: остановиться и запросить у владельца новый ID из меню MCP (Copy session ID).
- Никаких `git commit/push` без разрешения владельца; план и спек остаются uncommitted.
- Текст-only модель: проверка только структурными зондами (имена, bounds, layout); визуальную проверку делает владелец в браузере.
- Не удалять и не переименовывать существующие слои файла (файл пуст; после плана на странице ровно 4 top-level фрейма).
- Имена слоёв — английские, семантические, kebab-case; UI-строки в макете — русские.
- Палитра (фикс): bg `#14161A`; status `#0E1013`; surface `#1E2228`; text `#E8EAED`; muted `#9AA0A6`; accent `#4F8DFD`; buttonText `#0B1220`.
- Создание фигур только через `penpot.createBoard/createRectangle/createEllipse/createText` (подтверждено `penpot_api_info({type:"Penpot"})`).
- Размер батча ≤ 40 форм; зонд-проверка после каждого батча; предупреждения о save-rollback трактовать как «батч не применён».

## Review Focus

1. Сессия протухла между батчами (вкладку переподключили) → вызовы падают с `ReferenceError`; ожидание: Task 0 это ловит, агент запрашивает новый sessionId. Тест: Task 0, step 1.
2. Цвет текста не применяется через `fills` → текст рендерится дефолтным цветом; ожидание: зонд замечает пустой `fills` и переключается на member из `penpot_api_info({type:"Text"})`. Тест: Task 2, step 3.
3. Свойства GridLayout отличаются от ожидаемых (columns/rowGap) → сетка не строится; ожидание: fallback на flex-строки с `columnGap: 8` по итогам Task 0. Тест: Task 3, step 2.
4. Auto-grow текста (`growType`) уводит bounds → ожидание: зонд сверяет bounds с геометрией плана. Тесты: probes Tasks 2–4.
5. Save-rollback/конкурентная правка в ответе батча → изменения не сохранены; ожидание: батч считается неприменённым, структура перечитывается до ретрая. Тест: read-back в verification-шагах всех задач.

---

### Task 0: Предпроверки и подтверждение API

**Files:**
- Modify: `docs/superpowers/plans/2026-12-08-tmdb-catalog-android.md` (записать подтверждённые имена в Interfaces Task 3)

**Interfaces:**
- Consumes: —
- Produces: подтверждённые member-имена цвета текста и свойства GridLayout/flex для Tasks 1–4.

- [ ] **Step 1: Зонд сессии и страницы**

`execute_code({sessionId:"luhuopj33x", code})`, где code возвращает `{file, currentPage, rootChildren}`.
Expected: `file === "Новый файл 1"`, активная страница `Page 1`. При `ReferenceError` — STOP, запросить новый sessionId у владельца.

- [ ] **Step 2: Доки API Text и GridLayout**

`penpot_api_info({type:"Text"})` и `penpot_api_info({type:"GridLayout"})`.
Зафиксировать: member цвета текста (ожидание `fills` по ShapeBase; если доки говорят иное — использовать его) и свойства GridLayout (ожидание `columns`, `rowGap`, `columnGap`; если отсутствуют — fallback flex-строки в Task 3).

- [ ] **Step 3: Записать итоги**

Добавить подтверждённые имена в блок Interfaces Task 3 этого плана (одна строка на свойство).

---

### Task 1: Палитра и фабрики в `storage`

**Files:** нет файлов; состояние в `storage` плагина.

**Interfaces:**
- Consumes: methods создания из Global Constraints; member цвета текста из Task 0.
- Produces: `storage.D` = `{bg,status,surface,text,muted,accent,buttonText}` (hex-строки из Global Constraints); `storage.factories` = `{board(name,x,y,w,h,opts), rect(name,x,y,w,h,opts), ellipse(name,x,y,d,opts), text(name,chars,x,y,opts), card(name,x,y,cardData), flexRow(name,x,y,w,h,gap)}`; opts: `{fill, radius, weight, flexDir, flexGap}`; все фабрики ставят `shape.name` и возвращают shape; `card(name,x,y,cardData)` создаёт board 104×192 с children `card-poster` (rect 104×156 radius 8 fill D.surface), `card-title` (text 12 D.text), `card-meta` (text 10 D.muted) по `cardData = {title, meta}`.

- [ ] **Step 1: Батч определения**

Определить `storage.D` и `storage.factories` на подтверждённых creation-methods; цвет текста — через member из Task 0; flex-опции — через `board.addFlexLayout(dir)` / установка `rowGap/columnGap` по докам Task 0.

- [ ] **Step 2: Зонд**

Вернуть `Object.keys(storage.D)` и `typeof` каждой фабрики. Expected: 7 ключей палитры, 6 функций (`function`).

---

### Task 2: Фрейм «Catalog — Default» — shell

**Files:** нет файлов; формы в Penpot-странице.

**Interfaces:**
- Consumes: `storage.factories.*` из Task 1.
- Produces: top-level board `Catalog — Default` (360×800, (0,0), fill D.bg) с children: `status-bar` (rect 360×24, (0,0), D.status), `status-time` (text «9:41» 12 D.text, (16,5)), `status-wifi` (rect 10×8, (312,8), D.muted), `status-battery` (rect 16×8, (328,8), D.muted), `search-field` (rect 284×40, (16,40), radius 20, D.surface), `search-placeholder` (text «Поиск…» 14 D.muted, (32,53)), `avatar` (ellipse d32, (312,44), D.surface), `tab-films` (text «Фильмы» 16 D.text weight 600, (16,96)), `tab-active-indicator` (rect 40×3, (16,124), D.accent), `tab-series` (text «Сериалы» 16 D.muted, (104,96)), `tab-genres` (text «Жанры» 16 D.muted, (200,96)).

- [ ] **Step 1: Батч создания**

Создать фрейм и shell через фабрики; children — `appendChild` в board фрейма.

- [ ] **Step 2: Зонд структуры и bounds**

`penpotUtils.shapeStructure(frame, 2)` + bounds `search-field` и `tab-films`.
Expected: имена из Interfaces; bounds `search-field` = x16 y40 w284 h40; `tab-films` x16 y96.

- [ ] **Step 3: Проверка цвета текста**

Прочитать `search-placeholder.fills`. Expected: `[{fillColor:"#9AA0A6",...}]`. Если пусто — использовать member цвета из Task 0 и перекрасить все созданные тексты.

---

### Task 3: Poster-grid и 9 карточек

**Files:** нет файлов; формы в Penpot-странице.

**Interfaces:**
- Consumes: `storage.factories.card`; подтверждённые свойства GridLayout из Task 0 (Interfaces Task 3 step 3).
- Подтверждено Task 0: цвет текста = `fills` (Fill[]); `Text.fontSize`/`fontWeight` — строки (`'12'`, `'600'`); GridLayout: `rowGap`/`columnGap` — числа, `columns: Track[]` создаётся через `addColumn('fixed', 104)` ×3, карточки через `grid.appendChild(child, row, col)`; TrackType = `'flex' | 'fixed' | 'percent' | 'auto'`.
- Produces: board `catalog-grid` 328×592 в (16,140) внутри `Catalog — Default` с 9 карточек `card-01`…`card-09` (104×192), колонки x ∈ {16,128,240}, строки y ∈ {140,340,540}, gap 8/8; fallback (если GridLayout без columns/rowGap): три flex-строки `grid-row-1..3` 328×192 в (16,140/340/540) с `columnGap: 8` и карточками по 3.

Данные карточек (фикс): `01 Название 01 2024 ★ 8.1`, `02 Название 02 2023 ★ 7.4`, `03 Название 03 2024 ★ 7.9`, `04 Название 04 2022 ★ 8.5`, `05 Название 05 2023 ★ 7.2`, `06 Название 06 2024 ★ 8.0`, `07 Название 07 2021 ★ 7.6`, `08 Название 08 2023 ★ 8.3`, `09 Название 09 2024 ★ 7.1` (meta-строка вида `2024 • ★ 8.1`).

- [ ] **Step 1: Батч grid + карточки**

GridLayout-путь: `board.addGridLayout()`, columns=3, rowGap=8, columnGap=8 (имена по Task 0), карточки через grid-appendChild с (row, col). Fallback-путь: три flex-строки, карточки appendChild по порядку.

- [ ] **Step 2: Зонд**

Прочитать layout фрейма/строки (тип, columns/rowGap или число строк) и bounds карточек `card-01`, `card-03`, `card-09`.
Expected: `card-01` x16 y140; `card-03` x240 y140; `card-09` x240 y540; `card-poster` w104 h156.

---

### Task 4: Фреймы состояний Loading / Empty / Error

**Files:** нет файлов; формы в Penpot-странице.

**Interfaces:**
- Consumes: `storage.factories.*`; геометрия shell из Task 2 (со смещением); grid-структура из Task 3.
- Produces: три top-level фрейма с теми же детьми что и Default, по offset X: Loading=400, Empty=800, Error=1200 (Y=0, 360×800, fill D.bg).
  - Loading: shell + grid-скелетоны `skeleton-card-01..09` (rect 104×192 radius 8 D.surface) в той же сетке/строках.
  - Empty: shell + `empty-icon` (ellipse d64, offset+148, 320, D.surface), `empty-title` (text «Ничего не найдено» 16 D.text, offset+112, 404), `empty-subtitle` (text «Измените запрос или фильтры» 12 D.muted, offset+95, 432).
  - Error: shell + `error-icon` (ellipse d64, offset+148, 320, D.surface), `error-title` (text «Не удалось загрузить» 16 D.text, offset+100, 404), `error-button` (board 120×40, offset+120, 440, radius 20, D.accent), `error-button-label` (text «Повторить» 14 D.buttonText, offset+148, 452).

- [ ] **Step 1: Батч Loading** (shell + 9 скелетонов).
- [ ] **Step 2: Зонд** — имена и bounds skeleton-карточек (x ∈ {416,528,640}).
- [ ] **Step 3: Батч Empty.**
- [ ] **Step 4: Зонд** — имена и bounds `empty-icon/title/subtitle`.
- [ ] **Step 5: Батч Error.**
- [ ] **Step 6: Зонд** — имена и bounds `error-icon/title/button/button-label`.

---

### Task 5: Финальная верификация и отчёт

**Files:** нет файлов.

**Interfaces:**
- Consumes: все фреймы Tasks 2–4.
- Produces: отчёт владельцу (таблица фреймов), запрос визуальной проверки в браузере.

- [ ] **Step 1: Зонд корня страницы**

Дети root-контейнера страницы == ровно 4 фрейма: `Catalog — Default`, `Catalog — Loading`, `Catalog — Empty`, `Catalog — Error` с bounds (0/400/800/1200, 0, 360×800).
- [ ] **Step 2: Структурный прогон**

`penpotUtils.shapeStructure(frame, 2)` для каждого фрейма; сверка имён с Interfaces Tasks 2–4.
- [ ] **Step 3: Отчёт**

Владельцу: таблица «фрейм → число форм → states»; напомнить про text-only ограничение и попросить глазами проверить вкладки Penpot. Коммиты не делать.