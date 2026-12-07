# Сторонние репозитории

Каталог `vendor/` — место для внешнего кода: SDK, библиотек, чужих приложений.
Содержимое `vendor/*` не коммитится (см. `.gitignore`), в git живут только
ссылки (submodule) и манифест `vendor.json`.

## Подключение

```bash
# ссылка на коммит внешнего репозитория (рекомендуется)
node tools/add-vendor.mjs player-sdk https://github.com/example/player-sdk --mode submodule

# код целиком в историю нашего репозитория
node tools/add-vendor.mjs epg-lib https://github.com/example/epg-lib --mode subtree

# локальный каталог (джойнкция на Windows) — удобно без сети
node tools/add-vendor.mjs epg-lib 'C:\work\epg-lib' --mode link
```

После подключения:

1. `git submodule update --init --recursive` на новой машине;
2. обновление — `git submodule update --remote vendor/<name>`;
3. манифест `vendor/vendor.json` фиксирует источник и режим подключения.

## Как использовать код

| Что подключили | Как встроить |
| --- | --- |
| JS/TS-библиотека | импорт из `extensions/<id>/index.ts` либо в модуле приложения |
| Расширение | `extensions/<id>/` + `id` в `extensions/registry.json` |
| Android-библиотека (AAR/модуль) | `include(":vendor-<name>")` в `settings.gradle.kts` + `implementation(project(":vendor-<name>"))` |
| Tizen/webOS SDK | положить рядом и подключить скриптом в `index.html` (вне бандла) |

Note: `settings.gradle.kts` lives in `apps/android-phone` / `apps/android-tv`,
but the vendor code sits in `vendor/<name>/` at the repo root. Gradle
resolves a module directory next to the settings file by default, so remap
the module to its real location:

```kotlin
include(":vendor-epg-lib")
project(":vendor-epg-lib").projectDir = File("../../vendor/epg-lib")
```

## Лицензии

Перед публикацией приложения проверьте лицензии стороннего кода. Список
подключений и лицензий ведите в `docs/THIRD_PARTY.md`.
