# Соглашения

## Файлы и модули

1. **Новый модуль — новая папка.** Один модуль = один каталог: точка входа,
   экран, данные и стили рядом. Никаких «общих» файлов, куда сваливаются
   функции разных модулей.
2. **Глобальная функция — отдельный файл.** `packages/core/src/**` держит по
   одной ответственности на файл (`detect.ts`, `emitter.ts`, `registry.ts`).
   Файлы `utils.ts` / `helpers.ts` не создаются.
3. **Стили — отдельно от кода.** Оформление живёт в `*.css` (web) и в
   дизайн-токенах `packages/design/tokens/*.json` (все платформы). В TS/Kotlin/
   Swift не должно быть «магических» цветов и размеров: только токены.
4. **Платформенное — в адаптер.** Всё, что знает про webOS/Tizen/Android/iOS,
   лежит в `packages/platform-*` или в `apps/<platform>` (хуки, манифесты).
   Ядро про платформы не знает.
5. **Мобильный дизайн — один шаблон.** Android и iOS используют общую тему
   `mobile` и одинаковую структуру экрана. Расхождение возможно только через
   токены, а не через локальные значения (см. `docs/MOBILE_DESIGN.md`).

## Именование

| Что | Стиль | Пример |
| --- | --- | --- |
| Каталоги, TS-файлы | kebab-case | `focus-manager.ts`, `home-module.ts` |
| Kotlin-файлы | PascalCase | `HomeScreen.kt`, `FeatureHost.kt` |
| Swift-файлы | PascalCase | `HomeView.swift`, `FeatureHost.swift` |
| Типы, классы | PascalCase | `PlatformDescriptor`, `ModuleRegistry` |
| Функции, переменные | camelCase | `detectPlatform`, `contextFor` |
| Константы-токены | строки | `'platform.web'`, `'ui.toast'` |
| CSS-классы | `.omp-` + BEM-ish | `.omp-card__title`, `.omp-row__track` |
| Android-пакеты | `com.omp.<platform>` | `com.omp.phone.feature.home` |
| Swift-типы | `<Name>Feature`, `<Name>View` | `HomeFeature`, `HomeView` |

Идентификаторы — английские, комментарии и документация — русские.

## TypeScript

- Импорты — относительные, с явным `.ts` (сборщик и Node резолвят одинаково):
  `import { detectPlatform } from '../platform/detect.ts';`
- Алиасы `@omp/*` — только между пакетами.
- **Никаких default-экспортов** — сборщик их не поддерживает.
- Имена верхнеуровневых объявлений уникальны во всём бандле (сборщик проверяет).
- Типы — строгие (`strict`, `noUncheckedIndexedAccess`), `any` не использовать;
  для неизвестного — `unknown` + сужение.
- Публичный API пакета — только через `src/index.ts`.

## CSS (webOS / Tizen)

- Только CSS-переменные из токенов: `var(--omp-color-brand)`,
  `var(--omp-space-4)`, `var(--omp-font-size-lg)`.
- Запрещены `gap`, `inset`, `grid-gap` — не поддерживаются на Chromium 53/56.
  Отступы — `margin` у соседних элементов.
- Анимации — только `transform`/`opacity` (дешёвые на ТВ).
- Фокус — `:focus` + `box-shadow` кольцом; не полагаться на hover.

## Android

- Одна Activity на приложение; экраны — composable-функции.
- Новая фича — пакет `feature/<name>/` с `XxxFeature.kt` (регистрация маршрута)
  и `XxxScreen.kt` (UI). Доступ к данным — только через репозиторий из `data/`.
- Строки — в `res/values/strings.xml`, не в коде.
- Размеры/цвета — из `OmpTokens` (генерируется из `packages/design`, тема `mobile`).
- `MainActivity` не должен расти: подключение модуля — одна строка в списке.
- Планшет — не отдельный экран, а масштаб шаблона; локальные `if (isTablet)`
  допустимы только для плотности/размеров, не для состава UI.

## Swift / iOS

- SwiftUI, iOS 15+, без сторонних зависимостей в каркасе.
- Новая фича — папка `Feature/<Name>/` с `<Name>Feature.swift` (регистрация
  маршрута) и `<Name>View.swift` (UI).
- Строки пока в коде; при локализации — `Localizable.strings`.
- Размеры/цвета — из `OmpTokens` (`apps/ios/OMP/Design/Generated`, генерируется).
- `AppContainer` и `RootView` не должны расти: подключение модуля — одна строка.
- `OMP.xcodeproj` не коммитится; источник правды — `project.yml`.
- Планшет — `horizontalSizeClass == .regular` → `Layout.tabletScale`.

## Тесты

- Юнит-тесты ядра: `packages/core/test/*.test.ts`, запуск `npm test`
  (node:test, без зависимостей).
- Тест обязан проверять поведение, а не реализацию; для платформенных веток
  передавайте окружение аргументом (см. `detectPlatform(env)`).
- Новый модуль без тестов допустим, но чистая логика (расчёты, парсинг,
  приоритеты) должна быть покрыта.

## Коммиты

Conventional Commits; описание — по-русски, с маленькой буквы, без точки
в конце:

```
feat(player): добавлен модуль плеера
fix(webos): исправлена обработка кнопки Back
docs(platforms): уточнены версии движков
chore(tools): обновлён генератор токенов
```

Область (`scope`) — модуль, пакет или платформа. Один коммит — одно
законченное изменение; сгенерированные файлы (`packages/design/build`, `dist`)
не коммитятся.
