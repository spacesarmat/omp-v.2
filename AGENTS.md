# OMP v2 — инструкции для агента

Мультиплатформенный клиент: Android Phone/Tablet, Android TV, LG webOS,
Samsung Tizen, iPhone/iPad. Общими остаются контракты, дизайн-токены и
правила; у каждой платформы своя сборка.

Источник правды — `docs/`, точка входа — [INDEX](docs/INDEX.md):
[ARCHITECTURE](docs/ARCHITECTURE.md) · [CONVENTIONS](docs/CONVENTIONS.md) ·
[PLATFORMS](docs/PLATFORMS.md) · [MOBILE_DESIGN](docs/MOBILE_DESIGN.md) ·
[GIT_WORKFLOW](docs/GIT_WORKFLOW.md) · [CI](docs/CI.md) ·
[KNOWLEDGE](docs/KNOWLEDGE.md)

## Команды

| Команда | Что делает |
| --- | --- |
| `npm run check` (он же `npm run pr`) | полный прогон: токены → i18n → тесты → сборка web → smoke |
| `npm run test` | юнит-тесты ядра (`packages/core/test/*.test.ts`, node:test) |
| `npm run build:web -- webos` / `-- tizen` | сборка web-бандла |
| `npm run test:web` | дымовой тест собранного бандла |
| `npm run tokens` | генерация токенов из `packages/design` |
| `npm run i18n` | генерация каталогов локализации (`--check` — только проверка) |
| `npm run dev:webos` / `dev:tizen` | сборка + локальный сервер (8080 / 8081) |
| `node tools/new-module.mjs <platform> <name>` | заготовка нового модуля |
| `npm run hooks:install` | git-хуки (`pre-commit`, `commit-msg`, `pre-push`) и шаблон коммита |

Node.js >= 22.13, git. **npm-зависимостей и интернета нет**: сборщик, тесты и
генераторы — встроенные модули Node в `tools/`.

## Жёсткие ограничения

1. **Chromium 53** (webOS 4 — baseline). В web-коде запрещены `async/await`,
   `?.`, `??`, поля классов, объектный spread, `gap`/`inset`/`grid-gap`.
2. **Никаких default-экспортов** и импортов без `.ts`; имена верхнеуровневых
   объявлений уникальны во всём бандле (это проверяет сборщик).
3. **Только токены**: цвета, размеры, шрифты — из `packages/design/tokens`,
   в TS/Kotlin/Swift/CSS не должно быть магических значений.
4. **Ядро без платформ и DOM**: `packages/core` не знает про webOS/Tizen/
   Android/iOS. Платформенное — в `packages/platform-*` или `apps/<platform>`.
5. **Один модуль — одна папка.** Общих `utils.ts` / `helpers.ts` нет.
6. **Точка входа не растёт**: подключение модуля — одна строка в списке.
7. **Строки — через i18n** (`packages/i18n/locales/{en,ru}.json`), не в коде.
   Каталоги en/ru обязаны быть полными и совпадать по ключам.
8. Сгенерированное не коммитится: `dist/`, `packages/design/build/`,
   `packages/i18n/src/generated/`, ассеты i18n приложений, `*.xcodeproj`.
9. Идентификаторы — английские, комментарии и документация — русские.
10. Коммиты — Conventional Commits, один коммит = одно законченное изменение.
    Формат проверяет `commit-msg`, явные секреты — `pre-commit`. Правила
    участия, ветки и PR — `CONTRIBUTING.md`; стандарт — `docs/tasks/git-standard.md`.

## База знаний

- Архитектурные решения фиксируются в `docs/adr/` по шаблону
  `0000-template.md`; каждый документ и ADR добавляется в `docs/INDEX.md`.
- Граф кода (локально, без LLM): `python -m graphify update .` после правок;
  запросы — `python -m graphify query "..."` / `explain "..."`.
  Результат в `graphify-out/` не коммитится. Подробности — `docs/KNOWLEDGE.md`.
- `docs/` можно открыть как Obsidian-vault; `docs/.obsidian/` в git не входит.

## Перед завершением задачи

- Прогнать `npm run check` (или объяснить, почему нельзя: нет Node.js). Native builds (JDK, Android SDK, Xcode) are not part of `npm run check`; CI covers them (see `docs/CI.md`).
- Проверить, что не добавлены зависимости и не изменены сгенерированные файлы.
- При изменении команд, структуры или процесса обновить документацию и
  `CHANGELOG.md` (`Unreleased`) в том же изменении.
- Не коммитить и не пушить без явной просьбы.

## Проектные скиллы

- `.opencode/skills/omp-module` — новый экран/фича на любой платформе.
- `.opencode/skills/omp-verify` — что и в каком порядке проверять.
- `.opencode/skills/omp-platform-ui` — токены, CSS, границы платформ.
- `.opencode/skills/omp-i18n` — добавление строк и каталогов.

Набор навыков ограничен в `.opencode/opencode.json`: кроме проектных доступны
`graphify`, `opencode`, `skill-creator` и `browser`. GSD, офисные и личные
навыки в этом проекте скрыты через `permissions`; чтобы вернуть навык —
удалите соответствующее правило `deny`.
