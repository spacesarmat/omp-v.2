# Расширения

Расширение — это отдельный модуль, который подключается к приложению, не меняя
его код. Так подключаются сторонние программы и репозитории.

## Структура

```
extensions/
  registry.json          # какие расширения включены в сборку
  example-hello/
    index.ts             # точка входа: регистрирует себя при загрузке
    README.md            # (опционально) описание
```

`registry.json`:

```json
{ "enabled": ["example-hello"] }
```

## Контракт

```ts
import { registerExtension } from '@omp/core';

registerExtension({
  manifest: { id: 'my-ext', name: 'My Extension', version: '1.0.0', platforms: ['tizen'] },
  setup(app) {
    // app: platform, capabilities, config, log, events, services, storage, modules
  },
  dispose() {
    // опционально: освобождение ресурсов
  },
});
```

Правила:

1. `manifest.id` уникален в рамках бандла.
2. `setup` вызывается после старта приложения; ошибка расширения не роняет приложение.
3. Обращаться к чужим сервисам — только через `app.services` (токены строками).
4. События — через `app.events`, не через прямые импорты модулей.
5. Расширение не должно импортировать код приложения (`apps/...`) — только `@omp/core`
   и, при необходимости, общие пакеты.

## Подключение стороннего расширения

Скопируйте (или подключите через `tools/add-vendor.mjs`) каталог с `index.ts`
в `extensions/<id>/`, добавьте `id` в `registry.json` и пересоберите приложение:

```bash
npm run build:web
```

Note: `tools/add-vendor.mjs` places vendor code under `vendor/<name>/` only;
it never creates `extensions/<id>/`. Copy or link the extension source into
`extensions/<id>/` and add the `id` to `extensions/registry.json` before
building: the builder loads enabled extensions only from `extensions/` and
skips entries whose `index.ts` is missing.

## Выключение

Уберите `id` из `registry.json`. Код расширения останется в репозитории, но
в бандл не попадёт.
