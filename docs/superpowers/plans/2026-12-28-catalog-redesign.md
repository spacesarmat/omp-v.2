# Catalog Redesign (Apple TV, вариант A) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Привести мобильный каталог к Apple TV-стилю (вариант A «Hero + ряды») как единую систему: segment-режимы → hero + ряды → экран описания → bottom-sheet раздач.

**Architecture:** Чистая логка (hero-rotation, row grouping) - отдельные модули с unit-тестами; UI - новые компактные компоненты (HeroCarousel, ModeSegments, WatchSheet) + правки CatalogScreen/CatalogDetailScreen/HomeScreen. Contracts `tmdb-details.ts`/`parsersSearch.ts`/`torrentHandoff.ts` не трогаем; core `apps/client` untouched.

**Tech Stack:** React Native (без библиотек навигации - state-based), TypeScript, vitest.

**Spec:** `docs/superpowers/specs/2026-12-28-catalog-redesign-design.md`

## Global Constraints

- Ветка `feat/catalog-redesign` (от main 84c2da4). Core `apps/client` не менять (owner 2026-12-25).
- Цвета/радиусы - только из `apps/mobile/src/ui/tokens.ts` (bg #101115, surface #181b22, accent #f5b700, onAccent #101115, overlay rgba(0,0,0,0.6)); не вводить ad-hoc цвета.
- Тексты - hardcoded RU по конвенции экранов каталога (без t()).
- UTF-8, окончания строк не менять; тесты/lint не ослаблять.
- vitest full suite + `tsc --noEmit` + eslint changed files - зелёные после каждого таска.
- Коммиты - только по явной команде senior'а (subagent НЕ коммитит).

## Review Focus

- Пустой trending (ключ введён, но сеть/DNS не отдаёт) - hero не должен падать/пустеть молча: состояние «ключ нет/ошибка» существующее, hero-блок рендерится только при непустом наборе (test: pickHeroChips([]) → []).
- Авторотация hero во время скролла рядов - rotation не должна перехватывать скролл/тапы (сдержанная анимация, pause при взаимодействии).
- People-режим и Поиск - не должны сломаться перестройкой (существующие пути не трогаем; test: buildRows не применяется к people).
- Тапы в зоне нижней панели (известный баг F7) - padding-bottom оверлеев сохраняется (260 в detail; проверить в sheet).
- Длинный overview/имена каста - numberOfLines сохраняется после restyle.

---

### Task 1: Чистая логика hero + рядов

**Files:**
- Create: `apps/mobile/src/ui/catalog-hero.ts`
- Test: `apps/mobile/src/ui/catalog-hero.test.ts`

**Interfaces:**
- Consumes: `Chip` из `../../../client/src/tmdb/catalog` (поля `key`, `title`, `kind` - существующие).
- Produces: `pickHeroChips(chips: Chip[], count: number): Chip[]` (первые `count` чипов, дедуп по `key`, max 5); `nextHeroIndex(current: number, length: number): number` (wrap-around; length<=0 → 0); `buildRows(chips: Chip[], rowSize: number): Chip[][]` (без хвостового неполного ряда, если он < rowSize/2 - порог 50%; пусто → []).

- [ ] **Step 1: Write failing tests** - pickHeroChips: dedupe по key, cap 5, пустой вход → []; nextHeroIndex: 0→1, last→0, length 0 → 0; buildRows: неполный хвост отбрасывается при < rowSize/2, сохраняется при >=, пустой вход → [].
- [ ] **Step 2: Run - FAIL** (`npx vitest run src/ui/catalog-hero.test.ts` из apps/mobile).
- [ ] **Step 3: Implement** три функции по сигнатурам.
- [ ] **Step 4: Run - PASS.**
- [ ] **Step 5: Commit (senior):** `feat(mobile): hero/rows pure logic`.

### Task 2: Компоненты HeroCarousel + ModeSegments

**Files:**
- Create: `apps/mobile/src/ui/HeroCarousel.tsx`
- Create: `apps/mobile/src/ui/ModeSegments.tsx`

**Interfaces:**
- Consumes: Task 1 (`pickHeroChips`, `nextHeroIndex`), `Chip`, `tokens.ts`, существующий паттерн image с fallback (как `imageBlock` в CatalogDetailScreen.tsx:287).
- Produces: `<HeroCarousel chips={Chip[]} onPress(chip) />` - backdrop-блок 16:9, название + ★рейтинг, кнопка «▶ Смотреть» (accent pill), точки-индикаторы, авторотация 4 с (setInterval, pause при onPress/scroll); `<ModeSegments modes={Array<{id,label}>} active={string} onPress(id) />` - pill-сегменты, активный accent-bg + onAccent-текст, горизонтальный скролл при переполнении.

- [ ] **Step 1: Реализовать оба компонента** (стиль - tokens; анимации сдержанные:opacity/transform, без параллаксов).
- [ ] **Step 2: `npx tsc --noEmit` + eslint - 0.**
- [ ] **Step 3: Commit (senior):** `feat(mobile): hero carousel + mode segments components`.

### Task 3: Перестройка CatalogScreen (trending → hero + ряды)

**Files:**
- Modify: `apps/mobile/src/ui/CatalogScreen.tsx` (MODES-табы → ModeSegments; trending-режим → HeroCarousel + buildRows-карусели; grid-режимы cols2/cols3/detailed/simple - для films/series/people/search без изменений, focus-постер: жёлкое кольцо + scale при нажатии через Pressable onPressIn/Out)

**Interfaces:**
- Consumes: Task 1/2; существующие `loadFeed/loadMore/people` пути (не трогать); `detailChip` overlay (существующий).

- [ ] **Step 1: ModeSegments вместо табу режимов** (те же MODES id/labels; people/search остаются).
- [ ] **Step 2: trending-режим:** hero из первых 5 чипов первой страницы + ряды по 8 чипов (rowSize=8), snap-скролл; infinite scroll по рядам сохраняется (loadMore добавляет в chips → buildRows пересчёт).
- [ ] **Step 3: films/series/search grid:** focus-стиль постера (кольцо accent + scale 1.05 при press).
- [ ] **Step 4: vitest full + tsc + eslint - green** (существующие тесты не должны сломаться).
- [ ] **Step 5: Commit (senior):** `feat(mobile): catalog hero+rows layout`.

### Task 4: WatchSheet - bottom-sheet раздач в detail

**Files:**
- Create: `apps/mobile/src/ui/WatchSheet.tsx`
- Modify: `apps/mobile/src/ui/CatalogDetailScreen.tsx` (результаты → sheet; CTA/restyle)

**Interfaces:**
- Consumes: существующие `detailWatch.ts` outcomes, `visibleResults` cap 50 + «Показать ещё» (сохранить!), DetailDeps.
- Produces: `<WatchSheet results visibleCount onMore onClose onPick(result) />` - frosted-панель (surface + overlay), grab-handle, строки: название (numberOfLines 1) · «size · seeds · parser» + кнопка «Скачать» (accent pill); закрытие по тапу вне/крестику; padding-bottom вне зоны таббара (260).

- [ ] **Step 1: Реализовать WatchSheet** (тот же паттерн оверлея, что detailChip).
- [ ] **Step 2: В CatalogDetailScreen:** «▶ Смотреть» → opening sheet вместо inline-списка; restyle по макету: backdrop с градиентом к контенту (LinearGradient не вводить - затемнение через overlay-View rgba(0,0,0,0.45) поверх нижней половины backdrop), мета-чипы одной строкой (surface pill), каст - круглые аватары (width/height 64, borderRadius 32) с именем под аватаром numberOfLines 1, «← Каталог» frosted-pill.
- [ ] **Step 3: vitest full + tsc + eslint - green.**
- [ ] **Step 4: Commit (senior):** `feat(mobile): watch bottom-sheet + detail restyle`.

### Task 5: Frosted-таббар HomeScreen

**Files:**
- Modify: `apps/mobile/src/ui/HomeScreen.tsx` (нижняя панель: surface + overlay полупрозрачность, активная вкладка accent, border-top тонкая)

- [ ] **Step 1: Правка стилей таббара** (tokens-only).
- [ ] **Step 2: tsc + eslint - 0.**
- [ ] **Step 3: Commit (senior):** `feat(mobile): frosted tab bar`.

### Task 6: Device smoke (S21)

- [ ] **Step 1:** Metro :8081 + `adb reverse`, cold start, dump UI: segment-режимы, hero «▶ Смотреть», ряды, тап карточки → detail restyle, «Смотреть» → sheet с раздачами, back-жест закрывает sheet/detail.
- [ ] **Step 2:** Evidence в `.superpowers/sdd/2026-12-28-catalog-redesign/smoke/`; отчёт с pass/fail.

---

## Self-review notes

- Spec coverage: segment (T3), hero+ряды (T1-T3), detail restyle (T4), sheet (T4), frosted tabbar (T5), smoke (T6). Non-goals соблюдены: contracts/new deps - нет.
- Type consistency: Chip из core; DetailDeps без изменений; WatchSheet пропсы зафиксированы в T4.
- Решения билдера (в доке): trending → hero+ряды; films/series/people/search - сетки с focus-стилем (не перестраиваются в ряды); без новых зависимостей (LinearGradient заменён overlay-затемнением).