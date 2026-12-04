---
name: OMP Platform UI
description: Правила UI и платформенных границ OMP - дизайн-токены, CSS для Chromium 53, фокус на ТВ, единый мобильный шаблон, разделение core и адаптеров. Использовать при верстке экранов, стилей, работе с токенами, навигацией пульта или при сомнении, в какой слой писать код.
---

# UI и платформенные границы

## Куда писать

```
apps/*                  композиция, навигация, платформенные хуки
packages/ui-web         компоненты и стили (только webOS/Tizen)
packages/platform-web   клавиши, lifecycle, storage для браузерных ТВ
packages/core           ядро без DOM и без платформ
packages/design         токены и темы — источник правды
```

Зависимости — только вниз. Если код знает про LG/Samsung/Android/iOS,
он живёт в `packages/platform-*` или `apps/<platform>`, но не в `core`.

## Токены

- Цвета, отступы, размеры шрифта — `var(--omp-*)` в CSS и `OmpTokens`
  в Kotlin/Swift. Литералов (`#fff`, `16px`, `24.dp`) быть не должно.
- Новое значение сначала добавляется в `packages/design/tokens/*.json`,
  затем `npm run tokens`; сгенерированное не править руками.
- Тема мобильных приложений одна: `mobile`. Android и iOS отличаются только
  токенами, не структурой экрана.

## CSS (webOS / Tizen, Chromium 53)

- Запрещены `gap`, `inset`, `grid-gap` — отступы через `margin`.
- Анимации — только `transform` и `opacity` (дешёвые на ТВ).
- Фокус — `:focus` + `box-shadow` кольцом; не полагаться на `:hover`.
- Классы — `.omp-` + BEM-ish: `.omp-card__title`, `.omp-row__track`.
- Стили — в `*.css`, не в TS.

## Навигация и пульт

- Стрелки — перемещение фокуса, Enter — выбор, Backspace/Back — назад.
- Фокус живёт в модуле-хосте; модуль только регистрирует отписки.
- Проверяйте сценарий «фокус ушёл за край экрана» и пустой список.

## Мобильный шаблон

- Один шаблон на Android и iOS; планшет — масштаб, не отдельный экран.
- Локальные `if (isTablet)` / `horizontalSizeClass` допустимы только для
  плотности и размеров, не для состава UI.
- На Android строки — в `res/values/strings.xml`; на iOS — через i18n-каталог.

## Проверка

```bash
npm run tokens
npm run build:web -- webos
npm run test:web
```

См. `docs/CONVENTIONS.md`, `docs/PLATFORMS.md`, `docs/MOBILE_DESIGN.md`.
