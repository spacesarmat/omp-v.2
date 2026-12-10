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

### Task E9a/E9c: Detail-nav + статусы List; статусы/ellipsis/annot Default; shimmer; Filters (ВЫПОЛНЕНО 2026-12-08, строки ledger E9a–E9-фин; секция E9 при записи в этот файл потерялась — recover-примечание)

### Task E8: Catalog — List по варианту L1 (ранг, плейсхолдер постера, статус релиза)

- [ ] **Step 1:** Батч: в каждой строке `list-row-N` добавить `list-rank-N` 16sp muted (rowX, rowY+30); постер сместить на rowX+28; title и meta на rowX+96; meta = статус: строки 1/2/4/5 «Вышел: ДД.ММ.ГГ • ★ X.X» muted + жёлтый рейтинг через range; строка 3 «Скоро: 15.01» active green и вместо постера — плейсхолдер: surface-прямоугольник (существующий list-poster-3) + инициал `list-poster-initial-3` 20sp muted по центру (rowX+50, rowY+36).
- [ ] **Step 2:** Зонд: rank-1 (2016,170); poster-1 x=2044; title-1 x=2112; meta-1 chars/fills (#9aa1ab + жёлтый range); meta-3 chars «Скоро: 15.01» fills #3add83; initial-3 (2066,176).

---

## Extension 4 (2026-12-09): полная пересборка с русскими именами + страница «Начальная»

**Status (2026-12-09): ВЫПОЛНЕНО.** Каталог: 8 фреймов с русскими именами (Главная 95 / Загрузка 68 / Пусто 45 / Ошибка 47 / 2 колонки 65 / Список 62 / Детали 60 / Фильтры 78 форм), свип 640 форм — палитра чистая. «Начальная»: Вход 17 / TorrServer — Поиск 31 / TorrServer — Установка 27 форм, свип 94 — палитра чистая. Инцидент ECONNRESET и чистка 28 сирот — в ledger (Extension 4). Evidence — зонды в транскрипте сессии 2026-12-09.

Владелец удалил все формы на странице «Каталог TMDB» (токены Global:30 сохранены). Задача: перерисовать каталог заново по спеке (Extensions 2/2c/3) с русскими именами фреймов и слоёв + построить страницу «Начальная» (авторизация, поиск/ввод TorrServer в LAN, установка TorrServer).

**Решения (озвучены владельцу, он продолжил работу — accepted по умолчанию):**
- Каталог: тот же визуальный язык (палитра 7 цветов, TMDB-паритет, навигация v2 с FAB «МОЁ» + SVG-логотип, бейджи рейтинга, правила центрирования и popup). Имена фреймов: «Каталог — Главная/Загрузка/Пусто/Ошибка/2 колонки/Список», «Материал — Детали», «Каталог — Фильтры». Слои — русские kebab-аналоги прежних английских имён.
- «Начальная» (3 фрейма 360×800, x 0/400/800, без нижней навигации — onboarding): «Вход» (email+пароль, «Войти» important, «или», «Войти через Telegram» surface, «Продолжить без аккаунта» — гостевой путь, решение ассистента: vault не утверждает обязательный вход, прежний каталог был без авторизации), «TorrServer — Поиск» (список найденных экземпляров со статусами ok/auth_required, refresh, ручной ввод URL, предупреждение о доверии сети по спеке TorrServer Integration), «TorrServer — Установка» (шаги 1-3, ссылка только на официальный GitHub — OMP не распространяет бинарник, GPL-3.0 conveyance).
- Геометрия: плоская структура (все формы — прямые дети фрейма, абсолютные координаты; flex-строки сетки отказаны ради надёжности E8-модели). Пресет-ряд: 3 чипа + сортировка + аннотация о прокрутке (4 чипа не влезают в 328px).
- Батчи ≤ 40 форм, зонд после каждого; сырые цвета (привязка токенов через plugin-API в Penpot 2.20.0 — заглушки, проверено зондом: applyToShapes/applyToken/applyToSelected no-op; прямая запись fillColorRefFile/RefId проходит валидацию, но не подтверждена в UI — пилот удалён вместе со всеми формами владельцем).

**API-финдинги Penpot 2.20.0 (новый runtime плагина):** `penpot.root` = Root Frame board, дети через `.children`; `allShape`/`one`/`getChildren` нет; обход — рекурсия по `.children`; `Page.findShapes(criteria)` доступен; координаты детей board — АБСОЛЮТНЫЕ (bounds не включают смещение родителя при rel-установке… фактически x/y = absolute page coords); `text.fontSize` — число (строка '12px' — ошибка); `align`/`verticalAlign` = 'center' работают (центрирование без ручных координат); `createText(строка)`; `createShapeFromSvg` → group + resize; `storage` глобален и переживает вызовы; `penpotUtils.findShape` больше нет. Сессия MCP: sessionId не передавать (единственная сессия — иначе «not connected»); при разрыве запросить у владельца переоткрытие файла.

## Extension 3 (2026-12-09): TMDB-паритет Default, backdrop Detail, полная панель фильтров, распространение хедера

**Status (2026-12-09):** E10–E13 выполнены — evidence: скриншоты владельца (таб «Люди», даты «17 июля 2026» в карточках, пресет-ряд, бейджи рейтинга, трюкнейт-аннотация; sheet фильтров уже на y=240 до E17). Транскрипт исполнения — не в этой сессии (сессия другого агента / нераскрытый ход), поэтому чекбоксы ниже не проставлены задним числом. E14–E17 (навигация v2 + FAB/логотип, бейджи, центрирование, sheet-handle) — выполнены в этой сессии, строки ledger E14–E17. Токены: заполнены владельцем вручную через UI по guidance-скринам (правило имён: точка-разделитель, глобальные пути); спека обновлена.

Источник функционала — проверено живым fetch-ом `themoviedb.org/movie?language=ru` 2026-12-09: табы **Популярные / Смотрят сейчас / Ожидаемые / Лучшие**; сортировка **Популярность / Рейтинг / Дата выпуска / Название (убыв./возвр.)**; карточка списка = **постер + название + дата выхода** («17 июля 2026»); разделы сайта: **Фильмы, Сериалы, Люди, Награды, Ещё**. Все батчи — `tools.penpot.execute_code({sessionId, code})` (код актуализировать при смене вкладки), зонд после каждого, дети плоских boards — абсолютные координаты (E8-правило), ресайз только `resize()` (width — getter).

### Task E10: Catalog — Default по функционалу TMDB

Изменения: «Жанры» → **«Люди»**; ниже табов — строка пресетов (табы сайта) + кнопка сортировки; в карточках статус заменён на **дату выхода**; сетка сдвинута (rows y 148/344/540, card 104×186, poster 104×154).

- [ ] **Step 1:** Батч:

```js
const F = storage.factories, D = storage.D;
const f = penpotUtils.findShape(c => c.name === 'Catalog — Default');
// 1) Жанры -> Люди
const films = penpotUtils.findShape(c => c.name === 'tab-films', f);   films.y = 88;
const series = penpotUtils.findShape(c => c.name === 'tab-series', f); series.y = 88;
const people = penpotUtils.findShape(c => c.name === 'tab-genres', f);
people.name = 'tab-people'; people.characters = 'Люди'; people.x = 200; people.y = 88;
people.fills = [{ fillColor: D.muted, fillOpacity: 1 }];
const ind = penpotUtils.findShape(c => c.name === 'tab-active-indicator', f); ind.y = 110;
// 2) строка пресетов (табы страницы фильмов сайта)
const P = [['popular', 'Популярные', 64, true], ['watching', 'Смотрят сейчас', 82, false],
           ['upcoming', 'Ожидаемые', 60, false], ['top', 'Лучшие', 40, false]];
let cx = 16;
for (const [k, label, w, active] of P) {
  const b = F.board('preset-chip-' + k, cx, 118, w, 22, { fill: active ? D.active : D.surface, radius: 11 });
  f.appendChild(b);
  const t = F.text('preset-chip-' + k + '-label', label, cx, 122, { size: 10, color: active ? D.buttonText : D.muted });
  b.appendChild(t);
  await penpot.waitForLayoutUpdate();
  t.x = cx + Math.round((w - t.width) / 2);
  cx += w + 6;
}
f.appendChild(F.rect('preset-sort-btn', cx, 118, 22, 22, { fill: D.surface, radius: 6 }));
const sg = F.text('preset-sort-glyph', '↓', cx, 121, { size: 10, color: D.muted });
await penpot.waitForLayoutUpdate(); sg.x = cx + Math.round((22 - sg.width) / 2);
// 3) сетка: даты вместо статусов
const dates = ['17 июля 2026', '21 мая 2026', '6 марта 2026', '12 февраля 2027', '30 октября 2025',
               '15 января 2026', '8 июня 2026', '24 апреля 2026', '2 января 2025'];
for (let r = 0; r < 3; r++) {
  const row = penpotUtils.findShape(c => c.name === 'grid-row-' + (r + 1), f);
  row.y = 148 + r * 196;
  for (const card of (row.children || [])) {
    card.resize(104, 186);
    const poster = penpotUtils.findShape(c => c.name === 'card-poster', card);
    const title = penpotUtils.findShape(c => c.name === 'card-title', card);
    const meta = penpotUtils.findShape(c => c.name === 'card-meta', card);
    poster.resize(104, 154); poster.x = card.x; poster.y = card.y;
    title.x = card.x; title.y = card.y + 157;
    meta.characters = dates[Number(card.name.slice(-2)) - 1];
    meta.x = card.x; meta.y = card.y + 172;
    meta.fills = [{ fillColor: D.muted, fillOpacity: 1 }];
  }
}
```

- [ ] **Step 2:** Зонд: табы y=88, индикатор y=110; 5 форм пресет-строки (chip-popular fill #3add83, label центрирован); grid-row ys 148/344/540; card-01 poster 104×154, meta «17 июля 2026»; нижний край row-3 = 726 < 744.

### Task E11a: Material — Detail — backdrop + edit-бейджи (батч 1)

Свободная полоса: описание (312) → кнопки (660) = 348px. Backdrop 360×216 под статус-баром; постер уменьшается до 104×156 (native 2:3 TMDB) и накладывается на нижний край backdrop.

- [ ] **Step 1:** Батч:

```js
const F = storage.factories, D = storage.D;
const f = penpotUtils.findShape(c => c.name === 'Material — Detail');
const bd = F.rect('detail-backdrop', 2400, 24, 360, 216, { fill: D.surface });
f.appendChild(bd);
// градиент backdrop (эксперимент X1): linear fill, fallback — плоский surface
let grad = false;
try {
  bd.fills = [{ fillOpacity: 1, fillColorGradient: { type: 'linear', startX: 0, startY: 0, endX: 0, endY: 1,
    stops: [{ offset: 0, color: '#232833', opacity: 1 }, { offset: 1, color: '#101115', opacity: 1 }] } }];
  grad = !!(bd.fills && bd.fills[0] && bd.fills[0].fillColorGradient);
} catch (e) { grad = false; }
if (!grad) { // затенение стеком полупрозрачных rect
  f.appendChild(F.rect('detail-backdrop-fade-1', 2400, 120, 360, 72, { fill: D.bg })).fills = [{ fillColor: D.bg, fillOpacity: 0.4, fillEnabled: true }];
  f.appendChild(F.rect('detail-backdrop-fade-2', 2400, 192, 360, 48, { fill: D.bg })).fills = [{ fillColor: D.bg, fillOpacity: 0.7, fillEnabled: true }];
}
// reflow верха
const poster = penpotUtils.findShape(c => c.name === 'detail-poster', f);
poster.resize(104, 156); poster.x = 2416; poster.y = 176;
const title = penpotUtils.findShape(c => c.name === 'detail-title', f); title.x = 2536; title.y = 176;
const meta = penpotUtils.findShape(c => c.name === 'detail-meta', f); meta.x = 2536; meta.y = 212;
const genres = penpotUtils.findShape(c => c.name === 'detail-genres', f); genres.x = 2536; genres.y = 236;
// бейджи редактирования
f.appendChild(F.ellipse('detail-poster-edit', 2494, 310, 22, { fill: D.bg }));
const pg = F.text('detail-poster-edit-glyph', '✎', 2499, 313, { size: 11, color: D.text });
f.appendChild(pg); await penpot.waitForLayoutUpdate(); pg.x = 2494 + Math.round((22 - pg.width) / 2); pg.y = 313 + Math.round((15 - pg.height) / 2);
f.appendChild(F.ellipse('detail-backdrop-edit', 2722, 212, 22, { fill: D.bg }));
const bg2 = F.text('detail-backdrop-edit-glyph', '✎', 2727, 215, { size: 11, color: D.text });
f.appendChild(bg2); await penpot.waitForLayoutUpdate(); bg2.x = 2722 + Math.round((22 - bg2.width) / 2); bg2.y = 215 + Math.round((15 - bg2.height) / 2);
```

- [ ] **Step 2:** Зонд: backdrop (2400,24,360×216), флаг grad; poster (2416,176) 104×156; бейджи в bounds; пересечений title/meta с poster нет.

### Task E11b: Detail — изображения: источники + загрузка + сдвиг нижней половины (батч 2)

- [ ] **Step 1:** Батч:

```js
const F = storage.factories, D = storage.D;
const f = penpotUtils.findShape(c => c.name === 'Material — Detail');
// строка источников изображений (данные: TMDb images / OMDb Poster / TVDB banner+fanart)
const SRC = [['tmdb', 'TMDb', 38, true], ['omdb', 'OMDb', 42, false], ['tvdb', 'TheTVDB', 56, false]];
let cx = 2416;
for (const [k, label, w, active] of SRC) {
  const b = F.board('img-src-' + k, cx, 396, w, 22, { fill: active ? D.active : D.surface, radius: 11 });
  f.appendChild(b);
  const t = F.text('img-src-' + k + '-label', label, cx, 400, { size: 10, color: active ? D.buttonText : D.muted });
  b.appendChild(t);
  await penpot.waitForLayoutUpdate();
  t.x = cx + Math.round((w - t.width) / 2);
  cx += w + 6;
}
f.appendChild(F.rect('img-size-badge', cx, 396, 84, 22, { fill: D.surface, radius: 11 }));
const sb = F.text('img-size-badge-label', 'origin ▾', cx + 10, 400, { size: 10, color: D.muted });
f.appendChild(sb);
f.appendChild(F.text('detail-images-upload', 'Загрузить с устройства ›', 2416, 428, { size: 11, color: D.active }));
const tmdb = penpotUtils.findShape(c => c.name === 'detail-tmdb-link', f);
tmdb.characters = 'Открыть в TMDB ↗'; tmdb.x = 2568; tmdb.y = 428;
// сдвиг нижней половины (после E11a и этой строки)
const S = (n, y) => { const s = penpotUtils.findShape(c => c.name === n, f); s.y = y; };
S('detail-desc-1', 348); S('detail-desc-2', 368);
S('detail-cast-heading', 456);
[1, 2, 3].forEach(i => S('detail-cast-avatar-' + i, 478));
S('detail-credits-link', 526);
S('detail-trailers-heading', 560);
S('detail-trailer-1', 578); S('detail-trailer-play-1', 600);
S('detail-trailer-2', 578); S('detail-trailer-play-2', 600);
penpotUtils.findShape(c => c.name === 'detail-trailer-1', f).resize(120, 68);
penpotUtils.findShape(c => c.name === 'detail-trailer-2', f).resize(120, 68);
penpotUtils.findShape(c => c.name === 'detail-trailer-2', f).x = 2544;
penpotUtils.findShape(c => c.name === 'detail-trailer-play-2', f).x = 2544 + 46;
penpotUtils.findShape(c => c.name === 'detail-trailer-play-1', f).x = 2416 + 46;
```

- [ ] **Step 2:** Зонд: порядок ys (348 < 368 < 396 < 428 < 456 < 526 < 560 < 578+68=646 < 660 кнопок < 744 nav) — перекрытий нет; childCount ≈ 52.

### Task E12: Catalog — Filters — полная панель (жанр, год, рейтинг, статус, язык, сортировка, библиотека)

Решение: sheet пересоздаётся (360×560 на y=240 — 440px для 6 секций не хватает). Старые дети sheet удаляются `child.remove()` (эксперимент X3; fallback — перенос старых форм на x=4000 «out» + новый sheet рядом с аннотацией).

Состав (сверху вниз): «Фильтры ✕» (240+16); «Жанр» chips 2 ряда (мультивыбор, «✓» у выбранных: Все, Драма, Комедия, Триллер, Фантастика, Ужасы, Документальный); «Год» chips 2026/2025/2024/2023/2022 + «диапазон ▾»; «Рейтинг» chips «★ 7+» «★ 8+» «★ 9+»; «Статус» chips Вышел/Скоро/Снимается/Отменён; «Язык оригинала» chips Русский/Английский/Другое; «Сортировка» поле 328×36 «Популярность (убыв.) ▾» (значения = сайт); switch-строка «Только в библиотеке TorrServer» (трек 40×22 #3add83, knob 18 bg — параметр discover-запроса к своему API, не к TMDB); футер: «Сбросить» muted (2816,846) + «Показать результаты» 320×40 #f5b700 (2816,872).

- [ ] **Step 1:** Батч очистки + каркаса sheet (~20 форм): удалить детей sheet, создать sheet board (2800,240,360,560, fill #181b22, radius 16 сверху), заголовок+✕, 6 heading-текстов 12sp weight 600 (x=2816, ys 78/142/206/270/318/366 относительно верха → абсолют), сортировка-поле, switch track+knob, reset, apply.
- [ ] **Step 2:** Батч чипов (~36 форм — при риске >40 разбить): жанры 7 + годы 6 + рейтинг 3 + статус 4 + язык 3, все rect h22 r11 surface + label 10 muted; выбранные: chip-genre-all (fill #3add83, label #101115, «✓» справа), chip-year-2024, chip-rating-8.
- [ ] **Step 3:** Зонд: sheet (2800,240,360,560); bottom 800 = край фрейма; apply (2816,872) в bounds; count секций=6+switch; ни одной формы за x>3160 кроме «out»-фолбэка.

### Task E13: Распространение хедера (Loading/Empty/Error/2col/List) + статус-даты List

- [ ] **Step 1:** Батч: в 4 каталожных фреймах: «Жанры»→«Люди» (name tab-people), табы y88, индикатор y110; «≡» filter-icon y см. 118 (ALIGN-подстройка после зонда). В List (rows не двигаются): meta-N = `17 июля 2026 • ★ 8.1` (год в рамке даты жёлтым — новый маппинг), строка 3 `Премьера: фев 2027` (слово «Премьера:» зелёным range), строка 5 `Отменён (окт 2026)` line-through остаётся; плейсхолдер-«Н» строки 3 сохраняется.
- [ ] **Step 2:** Зонд: metas List = новые строки; tab-people во всех фреймах; свип fills ⊆ палитры.
- [ ] **Step 3:** Финальный свип всего файла + отчёт владельцу (визуальная проверка).

### Эксперименты (проверить в первом же зонде, правила ниже подтвердить или откатить)

- **X1 gradient fill** через `fills[0].fillColorGradient` — fallback уже в коде E11a (стеки rect).
- **X2 real image**: `fetch(url).blob()` → путь в plugin-API нет (`createImageFill`/`createImage` не подтверждены) → в mid-fi остаётся градиентная заглушка; при неудаче ruling: «изображения — stage implementation, макет = placeholder». Кандидат URL для теста (проверен на доступность с ПК, 404/200): `raw.githubusercontent.com/thomasdarimont/penpot/main/README.md` даёт 404 — raw github доступен; картинку взять из `docs/knowledge` (PNG в репо) как data: через FileReader → тоже требует API-метода. Решение фиксировать в ledger после X2.
- **X3 `child.remove()`** для очистки sheet.
- **X4 `moveTo(parent,index)`** для z-order backdrop (если градиент-кейс требует). В коде E11a backdrop добавлен appendChild ДО reflow-детей? НЕТ — дети уже есть, backdrop ляжет поверх. Исправление перед прогоном: после создания bd — `try { bd.moveTo(f, 0); } catch(e) { /* X4 failed: backdrop скрыт за контентом, пересобрать */ }` — добавить в Step 1 E11a.

### Pending (решения владельца — не блокируют E10/E11, блокируют E12-состав)

1. Кандидат замены «Жанры»: **Люди** (рекомендую, есть на сайте) / **Коллекции** / **Награды** / **Подборки**.
2. Секции Filters: брать все 6 или резать (минимум жанр+год+сортировка)?
3. «Только в библиотеке TorrServer» — оставляем?
4. Реальный постер (data URI, чанки ~3к) — да/нет.