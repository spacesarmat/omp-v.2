# Архитектура

## Слои

```
apps/*            приложения: композиция, навигация, платформенные хуки
   │              (Android и iOS — нативные, на общих токенах дизайна)
   │
packages/ui-web   компоненты и стили (только webOS/Tizen)
packages/platform-web  адаптер браузерных ТВ: клавиши, lifecycle, storage
   │
packages/core     ядро без DOM и без платформенных зависимостей
packages/design   токены и темы (источник правды для всех платформ)
```

Зависимости идут только вниз. `core` не знает ни про DOM, ни про Android,
ни про iOS, ни про LG/Samsung. Приложение само решает, какой адаптер подставить.

Android и iOS не используют TS-ядро напрямую: у них свои рантаймы, поэтому
общими остаются **дизайн-токены** и **архитектурный шаблон** (AppContainer +
FeatureModule + FeatureHost), продублированный на Kotlin и Swift. Это осознанно:
одна кодовая база на Swift/Kotlin/TS стоила бы дороже, чем два небольших слоя
нативной склейки.

## Ядро (@omp/core)

| Файл | Ответственность |
| --- | --- |
| `src/app.ts` | `createApp`: платформа + конфиг + лог + события + модули |
| `src/platform/detect.ts` | определение платформы по UA/API, чистые функции |
| `src/platform/capabilities.ts` | ввод, фокус, хранилище |
| `src/events/emitter.ts` | типизированный эмиттер |
| `src/modules/*` | контракт модуля, реестр, зависимости, изоляция ошибок |
| `src/extensions/extensions.ts` | регистрация и запуск расширений |
| `src/services/services.ts` | service locator для межмодульных связей |
| `src/config/config.ts` | слоистый конфиг, чтение по пути |
| `src/logging/logger.ts` | уровни, области, подменяемый sink |
| `src/storage/storage.ts` | адаптер хранилища + JSON-обёртка |

Правило: **новая глобальная функция — новый файл**. Файлы-свалки
(`utils.ts`, `helpers.ts`) не создаются; исключения — только если функция
действительно относится к уже существующему модулю.

## Модули

```ts
const module: AppModule = {
  manifest: { id: 'player', name: 'Player', version: '0.1.0', platforms: ['webos', 'tizen'] },
  start(ctx) { /* ctx: platform, capabilities, config, log, events, storage, services */ },
  stop() { /* освобождение ресурсов */ },
};
```

- зависимости объявляются в `manifest.requires`, порядок вычисляет реестр;
- цикл или неизвестная зависимость — ошибка на старте, а не «тихий» баг;
- падение одного модуля не останавливает остальные (попадает в отчёт и лог);
- модули не импортируют друг друга: только события и сервисы.

Модуль-заготовка создаётся командой:

```bash
node tools/new-module.mjs webos catalog
node tools/new-module.mjs android-phone profile
node tools/new-module.mjs ios favorites
```

## Расширения

Расширение — внешний код, который регистрируется при загрузке и получает `App`:

```ts
registerExtension({ manifest: {...}, setup(app) { ... } });
```

Список включённых — `extensions/registry.json`; сборка добавляет их файлы в
бандл. Так третья сторона может добавить функциональность, не меняя ядро.
Подробнее — [extensions/README.md](../extensions/README.md).

## Дизайн-токены

```
packages/design/tokens/base.json              базовые значения
packages/design/tokens/themes.json            манифест: тема -> платформы
packages/design/tokens/themes/mobile.json     телефоны и планшеты: android-phone + ios
packages/design/tokens/themes/android-tv.json
packages/design/tokens/themes/webos.json
packages/design/tokens/themes/tizen.json
            │ tools/gen-tokens.mjs
            ├─ build/web/tokens.css              CSS-переменные --omp-* (все темы)
            ├─ build/android/mobile/…            Kotlin + XML (Compose)
            ├─ build/android/tv/…                Kotlin + XML для ТВ
            └─ apps/ios/OMP/Design/Generated/…   OmpTokens.swift (SwiftUI)
```

Одна тема может обслуживать несколько платформ (`mobile` → Android и iOS),
поэтому значения на телефоне и iPhone не могут разойтись. Android-проекты не
копируют токены: `sourceSets` подключают сгенерированные каталоги. iOS получает
Swift-файл в своём таргете (каталог в `.gitignore`). Тема web-приложений
переключается атрибутом `data-platform` на `<html>` (для `mobile` селектор
включает оба идентификатора).

Что менять:

- новый цвет/отступ → `tokens/base.json` (и, при необходимости, тема);
- отличие платформы → `tokens/themes/<тема>.json`;
- новая платформа в существующей теме → список `platforms` в `themes.json`;
- после правки — `npm run tokens`.

## Сборка web-приложений

`tools/build-web.mjs` — сборщик без зависимостей:

1. граф модулей от `src/main.ts`, алиасы `@omp/*`;
2. снятие типов встроенным `stripTypeScriptTypes`;
3. склейка в один IIFE-бандл (Tizen 4 / webOS 4 не поддерживают ESM);
4. `styles.css` = токены + стили UI-кита + стили приложения;
5. копирование `index.html`, манифеста платформы и иконок в `dist/<app>`.

Ограничения осознанные: нет default-экспортов, нет code splitting, имена
верхнеуровневых объявлений уникальны. Когда появится реальная нагрузка,
сборщик заменяется на esbuild/rollup — контракты модулей при этом не меняются.

## Android

Оба Android-проекта независимы (свой `settings.gradle.kts`, свой `applicationId`)
и собраны по одной схеме:

```
app/src/main/java/com/omp/<phone|tv>/
├─ OmpApplication.kt      создание AppContainer
├─ MainActivity.kt        единственная Activity, собирает FeatureHost
├─ core/                  FeatureModule, FeatureHost, AppContainer
├─ data/                  модели и репозиторий (интерфейс + реализация)
├─ design/Theme.kt        Material3-тема из токенов
└─ feature/<name>/        экран + модуль; новая фича = новый пакет
```

Различия платформ:

- **Phone**: вертикальный LazyColumn, горизонтальные LazyRow, ввод касанием.
- **TV**: 10-foot UI, принудительный стартовый фокус (`FocusRequester`),
  увеличение и кольцо при фокусе, `BackHandler`, крупные отступы из ТВ-темы.

`tv-material` (androidx.tv) сознательно не подключён в каркасе: сначала проще
проверить поведение на обычном Material3, затем заменить компоненты точечно.

Планшет — то же приложение: строго портретная ориентация
(`screenOrientation="portrait"`, `resizeableActivity="false"`), при ширине
≥ 600dp масштабируются отступы и карточки на `layout.tablet-scale`.

## iOS

```
apps/ios/
├─ project.yml             XcodeGen: project-файл генерируется, а не коммитится
├─ OMP/
│  ├─ App/                 OmpApp (@main), RootView
│  ├─ Core/                AppContainer, FeatureModule, FeatureHost
│  ├─ Data/                модели + репозиторий
│  ├─ Design/              Theme.swift + Generated/OmpTokens.swift
│  └─ Feature/<Name>/      Feature + View, новая фича = новая папка
└─ Tests/OmpTests/         XCTest на реестр модулей
```

Схема та же, что на Android: `AppContainer` собирает зависимости, `FeatureHost`
регистрирует маршруты, `RootView` показывает стартовый экран. iPhone и iPad —
одно приложение (`TARGETED_DEVICE_FAMILY: "1,2"`), дизайн совпадает с
Android-телефоном (тема `mobile`) и масштабируется через
`horizontalSizeClass == .regular` → `OmpTokens.Layout.tabletScale`.

Swift-код не использует TS-ядро: он получает только сгенерированные токены.
Это позволяет держать одинаковый дизайн без общего рантайма.

## Как добавить платформу

1. `PlatformId` и ветку детекта в `packages/core/src/types.ts` / `detect.ts`;
2. тему в `packages/design/tokens/themes.json` (+ файл переопределений);
3. приложение в `apps/<id>` с собственным манифестом упаковки;
4. адаптер в `packages/platform-<id>` (если платформа браузерная — новый
   пакет по образцу `platform-web`);
5. строку в таблицу [docs/PLATFORMS.md](PLATFORMS.md) и в корневой README.

Ядро и UI при этом не меняются.
