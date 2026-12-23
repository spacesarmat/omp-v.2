# TV-client-phase: classic IIFE bundle для всех платформ (design)

Дата: 2026-12-23. Статус: APPROVED (владелец, 2026-12-23, «Хорошо»; выбор
решения делегирован агенту — «Для тв выбери оптимальное решение»).
Follow-up источник: owner-report §5 item 6 (TV-client-phase:
legacy-bundling/полифиллы); план decision 17 (classic-script bundling
оставлен на эту фазу).

## Intent и why

Срез 2 собрал клиент под `target: 'chrome53'`, но Vite-target
транспилирует ТОЛЬКО синтаксис. Фактические блокеры запуска на
Chromium 53 (webOS 4.0 — базовая платформа TV):

1. **`<script type="module">`** — Chromium 53 не исполняет module-скрипты
   (ES modules = Chrome 61+): приложение даже не стартует (проверено по
   `dist/index.html` среза 2).
2. **API-дыры в shipped-коде:** `Object.entries` (Chrome 54+) —
   `modules/userdata/src/sync/pull.ts:875,994`, `store.ts:141,271,873`;
   `padStart` (Chrome 57+) — `dedupe.ts:55`. (backupDelivery.ts чист —
   Object.entries только в комментарии.)

Всё остальное — в пределах 53: CSS только flex; `includes/startsWith`
(41/47+); IntersectionObserver — LazyImage с fallback; `globalThis` —
typeof-guard'ы; fetch/URLSearchParams (42/48+).

## Рассмотренные подходы

1. **@vitejs/plugin-legacy (SystemJS + core-js)** — отвергнут: новый
   тяжёлый деп (Dependency Control: обоснования нет), core-js-балласт на
   слабом TV-железе, совместимость с Vite 8 под вопросом; для одного
   чанка ~124 КБ преимущества нулевые.
2. **Двойная сборка (ESM для modern + IIFE для TV)** — отвергнута: UA/
   платформенная маршрутизация не нужна (TV-пакет — локальные файлы,
   webOS/Tizen WebView грузят свои ассеты; классический скрипт исполняют
   и modern-браузеры), лишний код и surface.
3. **Один classic IIFE-бандл для всех платформ** — ВЫБРАН (делегированное
   решение владельца): single-chunk уже mandated (plan TV-constraints,
   inlineDynamicImports), ESM-преимущества для ~124 КБ бандла нет,
   ноль новых зависимостей, один dist на все пакеты.

## Дизайн (spike-verified 2026-12-23)

1. **vite.config.ts:** `build.rollupOptions.output.format: 'iife'` +
   `inlineDynamicImports: true`; `modulePreload: false` (module-only
   фича); `target: 'chrome53'` остаётся. Hash имени чанка сохраняется
   (web cache-busting).
2. **Мини-плагин `omp:classic-script-tag`** (в vite.config,
   transformIndexHtml): Vite всегда пишет `<script type="module"
   crossorigin ...>` независимо от формата — generic regex переписывает
   тег бандла в classic (`<script src="./assets/index-*.js">`), hash
   сохраняется. Dev-server не трогается (его теги ссылаются на
   /main.tsx и /@vite/client — заменa no-op; dev для modern-браузеров).
3. **src/polyfills.ts** (новый, ~90 строк, без зависимостей, стиль
   комментариев как в остальных Chromium-53 файлах): `Object.entries`,
   `Object.values`, `String.prototype.padStart/padEnd` — каждый только
   при отсутствии built-in (`typeof` guard). **Импортируется ПЕРВЫМ** в
   `main.tsx`: в single-chunk IIFE порядок исполнения = порядок
   импортов, полифиллы гарантированно до любого app/module-кода.
4. **CSS:** без изменений (flex есть в 53).

## Verification

- Полная батарея: workspace-тесты, typecheck, lint, build EXIT=0,
  dist BigInt-скан 0, domutils вне бандла.
- dist-проверки: в index.html нет `type="module"`/`crossorigin` у
  скрипта бандла; заголовок чанка — IIFE-обёртка `(function(){...})();`;
  полифилл-маркеры присутствуют; нет ESM export statement'ов.
- Desktop smoke: собранный dist открывается и работает (classic-скрипт).
- Ограничение: реальный Chromium 53 на устройстве — device-verification
  фаза (здесь синтаксис+API закрыты детерминированно).

## Non-goals / anti-goals

- Не добавляем plugin-legacy/SystemJS/core-js (anti-goal: лишние
  зависимости и вес на TV).
- Не трогаем dev-server (остаётся ESM для modern).
- Не вводим dual-build/UA-маршрутизацию.
- Реальные TV-устройства — отдельная device-verification фаза.
