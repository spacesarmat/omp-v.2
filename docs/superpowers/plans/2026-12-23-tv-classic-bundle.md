# План: TV-client-phase — classic IIFE bundle для всех платформ

Дата: 2026-12-23. Спека: `docs/superpowers/specs/2026-12-23-tv-classic-bundle-design.md`
(APPROVED). Ветка: `fix/tv-classic-bundle` от `origin/main` (0c04a06).
Риск: низкий (локальные изменения в apps/client в рамках утверждённой
архитектуры; новых зависимостей нет; Chromium 53 baseline).

## Context (spike-verified)

- Vite 8: `build.rollupOptions.output.format: 'iife'` + `inlineDynamicImports:
  true` + `modulePreload: false` собираются без ошибок; чанк — настоящая
  IIFE-обёртка; НО Vite всё равно пишет `<script type="module" crossorigin>`
  в index.html → нужен transformIndexHtml-плагин (generic regex, hash
  имени чанка сохраняется).
- API-гэпы: `Object.entries` (pull.ts ×2, store.ts ×3), `padStart`
  (dedupe.ts ×1). Остальное в пределах 53 (CSS flex, includes/startsWith,
  IO-fallback, typeof-guards).

## Task 1: polyfills.ts + unit-тест

- NEW `apps/client/src/polyfills.ts` (LF, no BOM): Object.entries,
  Object.values, String.prototype.padStart/padEnd; каждый — только при
  отсутствии built-in (`typeof ... !== 'function'`); комментарии в стиле
  остальных Chromium-53 файлов («Chromium 53 baseline: ...»); без
  зависимостей. `noUncheckedIndexedAccess` учтён (keys[i] проверки).
- NEW `apps/client/src/polyfills.test.ts` (vitest, LF): для каждого
  полифилла — удалить built-in (`delete`/`undefined`), `vi.resetModules()`,
  динамический импорт модуля, assert поведение (entries по spec: own
  enumerable; padStart(2,'0') для dedupe-кейса; multi-char fill), затем
  restore в finally (не сломать другие тесты).
- Проверка: `pnpm --dir apps/client exec vitest run src/polyfills.test.ts`.

## Task 2: vite.config.ts

- `build.modulePreload: false`; `build.rollupOptions = { output: { format:
  'iife', inlineDynamicImports: true } }`; inline-плагин
  `omp:classic-script-tag` (transformIndexHtml: regex
  `/<script type="module" crossorigin (src="\.\/assets\/index-[^"]+\.js")><\/script>/`
  → `<script $1></script>`, с комментарием почему). `target: 'chrome53'`
  не трогать. Комментарии в стиле файла.
- Проверка: build EXIT=0; `dist/index.html` — script тег БЕЗ
  `type="module"`/`crossorigin`, hash сохранён; голова чанка
  `(function(){`; полифилл-маркер в чанке; нет ESM-export statement'ов
  (проверка word-boundary `export` — только строковые литералы).

## Task 3: main.tsx

- `import './polyfills';` ПЕРВОЙ строкой импортов (до стилей и App) —
  в single-chunk IIFE порядок исполнения = порядок импортов.
- Комментарий: почему первым (Chromium 53, execution order).

## Task 4: verification

- Полная батарея: `pnpm test` EXIT=0 (client 214+новые), `pnpm typecheck`,
  `pnpm lint`, `pnpm build` EXIT=0 (zero warnings).
- dist: BigInt-скан 0; domutils/node-html-parser вне бандла;
  index.html: нет `type="module"`, есть `<script src="./assets/index-*.js">`.
- Desktop smoke: `pnpm --dir apps/client exec vite preview` → открыть в
  браузере, проверить: рендер, логин-экран, ноль console-ошибок (classic
  скрипт исполняется в modern Chromium).
- EOL/BOM: polyfills.ts/polyfills.test.ts LF no BOM; main.tsx/vite.config
  CRLF сохранены (measure до/после).

## Task 5: commit + PR

- Ветка `fix/tv-classic-bundle` от `origin/main`; explicit-path add;
  conventional message: `feat(client): classic IIFE bundle + Chromium 53
  API polyfills (TV-client-phase)`.
- PR в main; ревью-цикл (CodeRabbit/Greptile) — фикс всех находок любой
  severity; merge только по явному разрешению владельца.

## Follow-up (не в этом срезе)

- Реальный Chromium 53 device-тест (device-verification фаза).
- Обновить README клиента (примечание про classic bundle) — по желанию.
- HANDOFF.json/.continue-here.md refresh (отстают на цикл).
