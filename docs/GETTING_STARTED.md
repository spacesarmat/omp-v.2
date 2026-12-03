# Первые шаги

## Что нужно установить

| Инструмент | Версия | Зачем |
| --- | --- | --- |
| Node.js | 22.13+ (проверено на 24) | токены, сборка web-приложений, тесты, генераторы |
| Git | 2.30+ | версии, вендоры, хуки |
| JDK | 17 или 21 | Android-сборка |
| Android Studio | любая актуальная | Android Phone/Tablet / TV |
| Xcode | 15+ (только macOS) | iOS-сборка |
| XcodeGen | 2.35+ | генерация `OMP.xcodeproj` из `project.yml` |
| webOS CLI (`ares-*`) | актуальная | webOS: упаковка и установка |
| Tizen Studio | 4.x+ | Tizen: упаковка, сертификаты, sdb |

pnpm и интернет для запуска **не требуются**: у проекта нет npm-зависимостей,
всё работает на встроенных модулях Node. XcodeGen ставится через `brew`, то есть
нужен только на macOS.

## Проверка окружения

```bash
node -v          # >= 22.13
git --version
npm run pr       # токены + 13 тестов ядра + сборка web + дымовой тест
```

Если всё зелёное — рабочее пространство готово. `npm run pr` — та же проверка,
что делает CI-джоба `web` (см. [docs/CI.md](CI.md)).

## Первый запуск web-приложения

```bash
npm run dev:webos
# открыть http://127.0.0.1:8080
```

Управление в браузере: стрелки — навигация по карточкам, Enter — выбор,
Backspace — Back (эмуляция кнопки пульта).

## Первый запуск Android (телефон и планшет)

```bash
npm run tokens
```

Затем откройте `apps/android-phone` (или `apps/android-tv`) в Android Studio.
Если wrapper отсутствует, выполните в каталоге проекта `gradle wrapper`
(Gradle 8.9+) и откройте проект заново. После синхронизации запустите
конфигурацию `app` на устройстве/эмуляторе.

Приложение для телефона работает и на планшетах: при ширине ≥ 600dp шаблон
масштабируется (см. [MOBILE_DESIGN.md](MOBILE_DESIGN.md)).

## Первый запуск iOS (iPhone и iPad)

Нужны macOS, Xcode 15+ и XcodeGen.

```bash
npm run tokens
cd apps/ios
xcodegen generate
open OMP.xcodeproj
```

В Xcode выберите симулятор iPhone или iPad и запустите схему `OMP`.
Консольная сборка без подписи:

```bash
xcodebuild -project OMP.xcodeproj -scheme OMP \
  -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build
```

## Куда писать код

| Задача | Куда |
| --- | --- |
| новый экран на ТВ | `node tools/new-module.mjs webos <имя>` (или `tizen`) |
| новый экран на Android | `node tools/new-module.mjs android-phone <имя>` |
| новый экран на iOS | `node tools/new-module.mjs ios <имя>` |
| общая логика web-ядра | `packages/core/src/...` + тест в `packages/core/test` |
| новый цвет/отступ/шрифт | `packages/design/tokens/*.json` → `npm run tokens` |
| мобильный шаблон/планшет | `docs/MOBILE_DESIGN.md`, тема `mobile` |
| платформенное API | `packages/platform-web/src/...` или `apps/<platform>/src/platform-hooks.ts` |
| сторонняя библиотека | `tools/add-vendor.mjs` + `docs/THIRD_PARTY.md` |
| расширение | `extensions/<id>/index.ts` + `registry.json` |

## Чек-лист перед коммитом

```bash
npm run pr        # токены + тесты + сборка web + дымовой тест
git status        # нет ли dist/, build/, Generated/, секретов
```

- [ ] изменения не ломают `npm run pr`;
- [ ] новые модули лежат в своих папках, глобальные функции — в своих файлах;
- [ ] цвета/размеры — только из токенов;
- [ ] для новой платформенной ветки добавлен тест или описана ручная проверка;
- [ ] документация обновлена, если менялись команды или структура.

`npm run hooks:install` включит pre-push хук с этой же проверкой.

## Что делать дальше

1. Определить домен приложения (каталог, плеер, EPG) и первый реальный модуль.
2. Заменить демо-данные (`apps/*/src/data`, `data/CatalogRepository.kt`,
   `apps/ios/OMP/Data`) на API.
3. Подключить воспроизведение: ExoPlayer/Media3 на Android, AVPlayer на iOS,
   `<video>`/HLS на ТВ.
4. Настроить реальные иконки, баннеры и launch screen под требования магазинов.
5. Подключить GitHub (`docs/GIT_WORKFLOW.md`) и включить CI (`docs/CI.md`).
