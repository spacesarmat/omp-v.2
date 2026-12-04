---
name: OMP Module
description: Добавление нового модуля или экрана в OMP для webOS, Tizen, Android Phone/TV или iOS. Использовать при создании фичи, экрана, папки feature, регистрации маршрута или когда нужна заготовка через tools/new-module.mjs.
---

# Новый модуль OMP

## 1. Сгенерировать заготовку

```bash
node tools/new-module.mjs <platform> <kebab-name>
```

`<platform>`: `webos` | `tizen` | `android-phone` | `android-tv` | `ios`.
Имя — kebab-case (`player`, `my-feature`).

Что появится:

| Платформа | Файлы |
| --- | --- |
| webos / tizen | `apps/<p>/src/modules/<name>-module.ts`, данные — `apps/<p>/src/data/<name>.ts` |
| android-phone / tv | `apps/<p>/.../feature/<name>/<Name>Feature.kt` + `<Name>Screen.kt` |
| ios | `apps/ios/OMP/Feature/<Name>/<Name>Feature.swift` + `<Name>View.swift` |

Если файл уже существует, генератор падает — это защита, а не ошибка.

## 2. Зарегистрировать (ровно одна строка)

- **webOS / Tizen**: `apps/<platform>/src/main.ts` →
  `app.modules.register(create<Name>Module({ mount }));`
- **Android**: список модулей в `MainActivity` / `AppContainer` →
  `moduleHost.start(listOf(..., <Name>Feature(...)))`
- **iOS**: массив фич в `apps/ios/OMP/Core/AppContainer.swift` →
  `<Name>Feature(catalog: catalog)`

Генератор печатает точную строку для web — используйте её, не изобретайте.

## 3. Структура и правила

- Один модуль = один каталог: точка входа, экран, данные и стили рядом.
- Не создавать `utils.ts` / `helpers.ts` и не сваливать чужие функции в модуль.
- Данные модуля — рядом с модулем; доступ к общим данным — через репозиторий
  (`data/`), а не прямыми импортами чужих фич.
- Связь между модулями — только сервисы (`ctx.services`) и события
  (`ctx.events`), не прямые импорты.
- `stop()` обязан снимать подписки и таймеры (массив `cleanups` — шаблон).
- Цвета/размеры — только токены `packages/design`, не литералы.
- Строки — через i18n (см. скилл `omp-i18n`), не хардкод.
- Платформенные API — через адаптер (`packages/platform-web`,
  `PlatformHooks`, `OmpTokens`), ядро не трогать.
- Точка входа приложения не должна расти: подключение — одна строка.

## 4. Проверить

```bash
npm run tokens && npm run i18n
npm run test
npm run build:web -- webos
npm run test:web
```

Для Android/iOS — сборка в Android Studio / Xcode, если окружение доступно;
иначе явно сказать, что нативная сборка не проверялась.

Подробности: `docs/ARCHITECTURE.md` (слои и контракты),
`docs/CONVENTIONS.md` (раскладка и именование).
