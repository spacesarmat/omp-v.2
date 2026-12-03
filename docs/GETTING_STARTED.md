# Первые шаги

## Что нужно установить

| Инструмент | Версия | Зачем |
| --- | --- | --- |
| Node.js | 22.13+ (проверено на 24) | сборка web-приложений, тесты, генераторы |
| Git | 2.30+ | версии, вендоры |
| JDK | 17 или 21 | Android-сборка |
| Android Studio | любая актуальная | Android Phone / TV |
| webOS CLI (`ares-*`) | актуальная | webOS: упаковка и установка |
| Tizen Studio | 4.x+ | Tizen: упаковка, сертификаты, sdb |

pnpm и интернет для запуска **не требуются**: у проекта нет npm-зависимостей,
всё работает на встроенных модулях Node.

## Проверка окружения

```bash
node -v          # >= 22.13
git --version
npm test         # 12 тестов ядра
npm run build    # dist/webos + dist/tizen
```

Если всё зелёное — рабочее пространство готово.

## Первый запуск web-приложения

```bash
npm run dev:webos
# открыть http://127.0.0.1:8080
```

Управление в браузере: стрелки — навигация по карточкам, Enter — выбор,
Backspace — Back (эмуляция кнопки пульта).

## Первый запуск Android

```bash
npm run tokens
```

Затем откройте `apps/android-phone` (или `apps/android-tv`) в Android Studio.
Если wrapper отсутствует, выполните в каталоге проекта `gradle wrapper`
(Gradle 8.9+) и откройте проект заново. После синхронизации запустите
конфигурацию `app` на устройстве/эмуляторе.

## Куда писать код

| Задача | Куда |
| --- | --- |
| новый экран на ТВ | `node tools/new-module.mjs webos <имя>` (или `tizen`) |
| новый экран на Android | `node tools/new-module.mjs android-phone <имя>` |
| общая логика (без UI) | `packages/core/src/...` + тест в `packages/core/test` |
| новый цвет/отступ/шрифт | `packages/design/tokens/*.json` → `npm run tokens` |
| платформенное API | `packages/platform-web/src/...` или `apps/<platform>/src/platform-hooks.ts` |
| сторонняя библиотека | `tools/add-vendor.mjs` + `docs/THIRD_PARTY.md` |
| расширение | `extensions/<id>/index.ts` + `registry.json` |

## Чек-лист перед коммитом

```bash
npm run check     # токены + тесты + сборка
git status        # нет ли dist/, build/, секретов
```

- [ ] изменения не ломают `npm run check`;
- [ ] новые модули лежат в своих папках, глобальные функции — в своих файлах;
- [ ] цвета/размеры — только из токенов;
- [ ] для новой платформенной ветки добавлен тест или описана ручная проверка;
- [ ] документация обновлена, если менялись команды или структура.

## Что делать дальше

1. Определить домен приложения (каталог, плеер, EPG) и первый реальный модуль.
2. Заменить демо-данные (`apps/*/src/data`, `data/CatalogRepository.kt`) на API.
3. Подключить воспроизведение: ExoPlayer/Media3 на Android, `<video>`/HLS на ТВ.
4. Настроить реальные иконки и баннеры под требования магазинов.
5. Подключить GitHub (`docs/GIT_WORKFLOW.md`) и включить CI.
