# TMDB Catalog Extension 2 — Nav / Density Variants / Detail Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (native, как и основной план) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Расширить макет каталога: нижняя навигация (5 пунктов, активное «Моё»), два варианта плотности контента (2 колонки, список с постером), pushed-экран карточки материала; рабочая палитра владельца вместо плейсхолдеров.

**Architecture:** Те же батчи `tools.penpot.execute_code` с явным `sessionId`; новая палитра в `storage.D`; зонд-проверка после каждого батча (text-only, структурные проверки).

**Tech Stack:** Penpot Plugin API, Penpot MCP (SaaS, OpenCode Code Mode).

**Spec:** `docs/superpowers/specs/2026-12-08-tmdb-catalog-android-design.md` (раздел Extension 2)

**Status:** 2026-12-08 — выполнено (native execution, сессия OpenCode); запись прогресса и rulings — `.superpowers/sdd/2026-12-08-tmdb-catalog-android/progress.md`.

## Extension 2b (2026-12-08): E9 — статусы, трюкнейт, shimmer, фильтры, Detail-nav

Подтверждено владельцем («Приступай»). Дизайн-решения из сообщения ассистента (6 пунктов).

### Task E9a: Detail — нижняя навигация + List — производственные статусы

- [x] **Step 1:** Навигация 360×56 (2400,744) в «Material — Detail», активное «Моё» (решение: копируем каталожную навигацию; альтернатива «Каталог active» не выбрана владельцем).
- [x] **Step 2:** Статусы List-строк: 1/3 «Снимается • Премьера: 15.01» (слово зелёным через TextRange), 2/4 «Завершён • Вышел: … • ★ …» (muted + жёлтый рейтинг), 5 «Отменён» (line-through).
- [x] **Step 3:** Зонд: nav-bar (2400,744); meta1 «Снимается • Премьера: 15.01»; meta5 «Отменён»; detailChildCount 38. GREEN.

### Task E9b: Статусы/трюкнейт Default+2col + shimmer Loading + аннотации

- [x] **Step 1:** Мета-статусы 9 карточек Default (компактный вид «Снимается • 15.01» / «Завершён • ★ X.X» / «Отменён») и 4 карточек 2col (полный «Снимается • Премьера 15.01»); все три вида статусов видны в сетках.
- [x] **Step 2:** Трюкнейт: card-04 Default title = «Название материа…» (демо ellipsis после ~16 симв.); аннотация `annot-truncation` на root (0,812): «Правило: maxLines=1, TextOverflow.Ellipsis (Compose) — резать по измеренной ширине, не по символам».
- [x] **Step 3:** Loading: opacity-волна по 9 скелетонам (1 / 0.7 / 0.45 по (n-1)%3) — статичный кадр shimmer; аннотация `annot-shimmer` (400,812): «Анимация: shimmer loop 1.2s; реализация: Compose shimmer modifier; в prototype-связях не моделируется».
- [x] **Step 4:** Зонд: title4 «Название материа…», meta4 «Отменён», sk1 opacity 1 / sk3 0.45; root = 7 фреймов + 2 аннотации. GREEN.

### Task E9c: Фильтры — фрейм + иконки в хедерах

- [x] **Step 1:** Фрейм «Catalog — Filters» (x=2800): фоновый каталог (header + 3 постера) → затемняющий оверлей 360×800 `#101115` @ 0.6 → bottom-sheet 360×440 (2800,360) surface, radius [16,16,0,0]; «Фильтры» + «✕»; 7 чипов жанров 2 ряда (чип = rect h32 r16 + label; «Все» selected: активный фон + тёмный текст, остальные bg-фон + текст); note «Фильтры применяются к выбранной вкладке каталога»; кнопка «Показать результаты» 320×44 (2816,740) important.
- [x] **Step 2:** Хедеры Default/2col/List: search-field сужен 284→244 (`resize()`; `width` — getter-only), добавлены `filter-icon` 28×28 (ox+268,46) surface r6 + глиф «≡».
- [x] **Step 3:** Зонд: frame (2800,0,360,800), sheet (2800,360,360), chip1 (2816,424,44), chip7 (2992,476,120), apply (2816,740,320), childCount 33; searchW 244 во всех трёх; иконки (268/1868/2268, 46). GREEN.

### Task E9-фин: Верификация

- [x] Свип fills: 0 цветов вне палитры; 327 форм; 8 фреймов x=0/400/800/1200/1600/2000/2400/2800; listMetas сверены.
- [x] Fix: оверлей фильтров создан с fillOpacity 1 (фабрика игнорирует ключ `opacity`) — зонд поймал, выставлен 0.6.

## Global Constraints

- `sessionId: "luhuopj33x"` во всех вызовах; при ReferenceError — stop, запросить новый ID.
- Палитра (фикс): bg `#101115`; surface/input/chrome `#181b22`; text `#eeeeee`; muted `#9aa1ab`; active `#3add83`; important `#f5b700`; buttonText `#101115`.
- Маппинг (ruling): active = активный таб + индикатор + активный пункт навигации; important = primary-кнопки + рейтинг в meta (если TextRange.fills работает); chrome status/nav = surface.
- Имена слоёв kebab-case английские; UI-строки русские; батч ≤ 40 форм; зонд после батча.
- Коммиты без разрешения владельца запрещены.

## Review Focus

1. Старые хексы палитры остаются где-то в дереве (пропуск перекраски) — зонд-свип fills после E1.
2. TextRange.fills не поддерживается билдом — жёлтый рейтинг не применяется; fallback: meta остаётся muted, ruling в ledger.
3. Навигация перекрывает контент (y 744–800 против контента до 732/700/652) — зонд bounds.
4. Новый фрейм накладывается на соседний (шаг X: 1600/2000/2400) — зонд top-level bounds.
5. Concurrent-write/rollback (уже случался в прошлом цикле) — read-back после каждого батча, topChildren сверяется.

---

### Task E1: Рабочая палитра + перекраска существующих фреймов

- [ ] **Step 1:** Батч: обновить `storage.D`; rebuild `storage.factories.card` под новую D; walk-реcolor по hex-map (`#14161a→#101115`, `#0e1013→#181b22`, `#1e2228→#181b22`, `#e8eaed→#eeeeee`, `#9aa0a6→#9aa1ab`, `#0b1220→#101115`) + name-map (`tab-films`, `tab-active-indicator`→`#3add83`; `error-button`→`#f5b700`; `error-button-label`→`#101115`); эксперимент `card-meta.getRange(idxStar, end).fills = #f5b700` на всех карточках с try/catch.
- [ ] **Step 2:** Зонд: свип всех fills по дереву — ожидаемый набор ⊆ {#101115, #181b22, #eeeeee, #9aa1ab, #3add83, #f5b700}; sample: search-field #181b22, tab-films #3add83, error-button #f5b700, frame bg #101115; флаг ratingYellow.

### Task E2: Нижняя навигация в 4 существующих фреймах

Геометрия: rect `nav-bar` 360×56 (ox,744) fill #181b22; 5 пунктов, центры x = ox+36/108/180/252/324: icon 20×20 radius 4 (center-10, 754) + label 10sp (center-?, 776); подписи Каталог/Новинки/Моё/Пульт/Настройки; активный «Моё»: icon+label #3add83 + dot 4×4 (center-2, 746) #3add83; остальные icon+label #9aa1ab. Имена: nav-bar, nav-{catalog,new,mine,remote,settings}-icon/-label, nav-mine-dot.

- [ ] **Step 1:** Батч A: навигация в Default + Loading (24 формы).
- [ ] **Step 2:** Зонд: nav-bar bounds (ox,744,360,56); nav-mine-label fills #3add83; nav-catalog-label #9aa1ab.
- [ ] **Step 3:** Батч B: навигация в Empty + Error.
- [ ] **Step 4:** Зонд: как Step 2 для ox=800,1200.

### Task E3: Фрейм «Catalog — 2col» (x=1600)

- [ ] **Step 1:** Батч: shell (status/header/tabs) + nav + 2 ряда flex-строк по 2 карточки: poster 160×240, card 160×276, rows y 140/424 h 276, columnGap 8; карточки card-01..04 (poster 160×240 r8, title 12, meta 10 с жёлтым рейтингом по флагу E1).
- [ ] **Step 2:** Зонд: topChildren содержит фрейм (1600,0,360,800); card-01 (1616,140), card-02 (1784,140), card-03 (1616,424); poster 160×240.

### Task E4: Фрейм «Catalog — List» (x=2000)

- [ ] **Step 1:** Батч: shell + nav + 5 строк `list-row-1..5` 328×96 (2016, 140+r*104): `list-poster-N` 56×84 r6 (0,6) surface; `list-title-N` 14 (72,20) text; `list-meta-N` 10 (72,44) muted (+жёлтый рейтинг по флагу).
- [ ] **Step 2:** Зонд: list-row-1 (2016,140), list-row-5 (2016,556); poster 56×84; bottom 652 < 744.

### Task E5: Фрейм «Material — Detail» (x=2400, без nav)

- [ ] **Step 1:** Батч: shell status+back (`detail-back` text «‹ Назад» 14 muted (2416,40)); hero `detail-poster` 120×180 r8 (2416,80); `detail-title` 20 (2552,80) «Название материала»; `detail-meta` 12 muted (2552,112) «2024 • ★ 8.1 • Drama» (+жёлтый рейтинг по флагу); `detail-genres` 12 muted (2552,136) «Drama • Sci-Fi»; `detail-desc-1/2` 12 muted (2416,280/300) заглушки; `detail-cta` board 152×40 r20 (2416,660) #f5b700 + `detail-cta-label` 14 #101115 «Смотреть» (2448,672); `detail-secondary` 152×40 r20 (2576,660) #181b22 + label 14 #eeeeee «В избранное» (2600,672).
- [ ] **Step 2:** Зонд: cta/secondary bounds и fills; topChildren содержит фрейм (2400,0,360,800).

### Task E6: Финальная верификация

- [ ] **Step 1:** Зонд: topChildren = 7 фреймов (0/400/800/1200/1600/2000/2400 × 0, 360×800); свип fills ⊆ новой палитры; count форм.
- [ ] **Step 2:** Отчёт владельцу + запрос визуальной проверки.

### Task E7: Detail — каст, полный состав, трейлеры, ссылка TMDB (вариант 1)

- [ ] **Step 1:** Батч в «Material — Detail»: `detail-cast-heading` 14sp weight 600 (2416,330) «В главных ролях»; 3 круга `detail-cast-avatar-1..3` 40×40 (2416+i*48, 352) surface; `detail-credits-link` 12sp active (2416,400) «Полный актёрский и съёмочный состав ›»; `detail-trailers-heading` 14sp (2416,434) «Трейлеры»; 2 превью `detail-trailer-1..2` 128×72 r8 (2416 / 2552, 456) surface + play-круг 28 (x+50, 478) fill bg; `detail-tmdb-link` 12sp important (2416,548) «Открыть каталог в TMDB ›».
- [ ] **Step 2:** Зонд: bounds новых форм; tmdb-link bottom ≈562 < кнопок 660 (перекрытий нет); childCount фрейма 26.

### Task E8: Catalog — List по варианту L1 (ранг, плейсхолдер постера, статус релиза)

- [ ] **Step 1:** Батч: в каждой строке `list-row-N` добавить `list-rank-N` 16sp muted (rowX, rowY+30); постер сместить на rowX+28; title и meta на rowX+96; meta = статус: строки 1/2/4/5 «Вышел: ДД.ММ.ГГ • ★ X.X» muted + жёлтый рейтинг через range; строка 3 «Скоро: 15.01» active green и вместо постера — плейсхолдер: surface-прямоугольник (существующий list-poster-3) + инициал `list-poster-initial-3` 20sp muted по центру (rowX+50, rowY+36).
- [ ] **Step 2:** Зонд: rank-1 (2016,170); poster-1 x=2044; title-1 x=2112; meta-1 chars/fills (#9aa1ab + жёлтый range); meta-3 chars «Скоро: 15.01» fills #3add83; initial-3 (2066,176).