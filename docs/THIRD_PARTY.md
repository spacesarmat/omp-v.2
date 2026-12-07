# Сторонние репозитории и программы

Два независимых механизма:

| Механизм | Для чего | Где живёт |
| --- | --- | --- |
| `vendor/` | внешний код/SDK целиком | отдельный репозиторий или локальная ссылка |
| `extensions/` | функциональность, встроенная в приложение | папка с `index.ts` + запись в `registry.json` |

## vendor/: подключение репозитория

```bash
# ссылка на коммит (рекомендуется) — история не раздувается
node tools/add-vendor.mjs player-sdk https://github.com/example/player-sdk --mode submodule

# код в историю нашего репозитория
node tools/add-vendor.mjs epg-lib https://github.com/example/epg-lib --mode subtree

# локальный каталог без сети (Windows junction / symlink)
node tools/add-vendor.mjs epg-lib 'C:\work\epg-lib' --mode link
```

- `vendor/*` не коммитится (`.gitignore`), в git остаются `.gitmodules` и
  манифест `vendor/vendor.json`;
- на новой машине: `git submodule update --init --recursive`;
- обновление: `git submodule update --remote vendor/<name>` + коммит ссылки.

### Использование

- **JS/TS-библиотека** — импорт из расширения или модуля приложения.
  Для пакета из npm-совместимого репозитория добавьте его в
  `pnpm-workspace.yaml`, чтобы работал pnpm.
  Note: adding a package to pnpm-workspace.yaml only enables pnpm
  resolution. The web builder (tools/build-web.mjs) resolves imports as
  relative paths or @omp/* aliases only; plain npm package names are not
  importable in web apps.
- **Расширение** — `extensions/<id>/index.ts` + `id` в `extensions/registry.json`.
- **Android-библиотека** — `include(":vendor-<name>")` в `settings.gradle.kts`
  нужного Android-проекта и `implementation(project(":vendor-<name>"))`.
  Note: `include(":vendor-<name>")` alone is not enough for a `vendor/`
  checkout: settings.gradle.kts must also point the Gradle project at the
  vendor folder, e.g. `project(":vendor-<name>").projectDir =
  file("../../vendor/<name>")`.
- **SDK платформы (webOS/Tizen)** — подключайте `<script>` в `index.html`
  вне бандла: такие SDK не должны попадать в общую сборку.
  Note: the web builder copies only the app's index.html (verbatim), the
  `copy` list from app.config.json (paths relative to the app directory;
  missing files are skipped with a warning) and the app's `assets/` folder
  into dist/. The repo-root `vendor/` folder is never copied, so place the
  SDK inside the app directory (e.g. apps/webos/assets/) and reference it
  from index.html with a relative path.

## extensions/: встроенные расширения

Контракт и пример — [extensions/README.md](../extensions/README.md).

Коротко:

```ts
import { registerExtension } from '@omp/core';

registerExtension({
  manifest: { id: 'my-ext', name: 'My Ext', version: '1.0.0', platforms: ['tizen'] },
  setup(app) { /* app.services, app.events, app.log */ },
});
```

## Лицензии и безопасность

Перед публикацией приложения:

1. Проверьте лицензию каждого вендора (MIT/Apache-2.0 допустимы, GPL — только
   если весь проект готов быть GPL).
2. Зафиксируйте коммит/тег, а не `main`: `git submodule update --remote`
   выполняется осознанно.
3. Прочитайте код, который исполняется в приложении: расширение получает
   доступ к сервисам и данным пользователя.
4. Храните список подключений и лицензий ниже.

## Реестр подключений

| Имя | Источник | Режим | Версия/коммит | Лицензия | Зачем |
| --- | --- | --- | --- | --- | --- |
| example-hello | собственный пример | extension | 0.1.0 | — | демонстрация контракта |

Обновляйте таблицу при каждом `add-vendor`.
