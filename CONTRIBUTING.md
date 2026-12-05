# Как участвовать в разработке

Спасибо за интерес к OMP. Проект развивается как мультиплатформенный клиент:
Android Phone/Tablet, Android TV, LG webOS, Samsung Tizen, iPhone/iPad.

Перед началом прочитайте [INDEX](docs/INDEX.md) и
[CONVENTIONS](docs/CONVENTIONS.md).

## Требования

- Node.js >= 22.13 и git.
- Для Android — JDK 17 + Android SDK (Android Studio).
- Для iOS — macOS, Xcode 15+ и XcodeGen.
- **Не добавляйте npm-зависимости и сетевые вызовы**: сборка, тесты и
  генераторы работают на встроенных модулях Node в `tools/`.

## Первая настройка

```bash
git clone https://github.com/spacesarmat/omp-v.2.git
cd omp-v.2
npm run hooks:install     # pre-push хук + шаблон коммита
npm run check             # токены, i18n, тесты, сборка web, smoke
```

`npm run hooks:install` настраивает `core.hooksPath = .githooks` и
`commit.template = .gitmessage`. Отключить:

```bash
git config --unset core.hooksPath
git config --unset commit.template
```

## Ветки

Основная ветка — `main`. Прямой push в `main` запрещён: изменения
попадают туда через Pull Request после зелёного CI.

| Ветка | Назначение |
| --- | --- |
| `feat/<тема>` | новая функциональность |
| `fix/<тема>` | исправление ошибки |
| `docs/<тема>` | документация |
| `test/<тема>` | тесты |
| `ci/<тема>` | CI и инфраструктура |
| `chore/<тема>` | обслуживание, сборка, зависимости |
| `hotfix/<тема>` | срочное исправление в `main` (по необходимости) |
| `release/<версия>` | подготовка релиза (когда появятся релизы) |

```bash
git switch main
git pull --ff-only
git switch -c feat/player-module
```

`develop` не используется: при текущем размере команды достаточно
trunk-based работы с короткоживущими ветками.

## Коммиты

Формат — [Conventional Commits](https://www.conventionalcommits.org/):

```
<тип>(<область>): <краткое описание>
```

Типы: `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`,
`ci`, `chore`.

Области: `core`, `design`, `i18n`, `webos`, `tizen`, `android-phone`,
`android-tv`, `ios`, `docs`, `ci`, `tools`, `repo`.

Примеры:

```
feat(player): add subtitle selection
fix(webos): restore Back handling after popstate
docs(index): add Git Standard task
refactor(core): simplify module registry
```

Правила:

- один коммит — одно законченное изменение;
- сообщение объясняет **зачем**, а не пересказывает дифф;
- шаблон подставляется из `.gitmessage` после `npm run hooks:install`;
- ломающие изменения помечаются `BREAKING CHANGE:` в футере;
- не коммитьте сгенерированное (`dist/`, `packages/design/build/`,
  `packages/i18n/src/generated/`, ассеты i18n приложений, `*.xcodeproj`).

## Pull Request

1. Обновите ветку от `main`.
2. Прогоните `npm run check`.
3. Заполните `.github/pull_request_template.md`.
4. Убедитесь, что в диффе нет секретов, ключей и локальных путей.
5. Дождитесь зелёных проверок `web`, `android (android-phone)`,
   `android (android-tv)`, `ios`.

Для пользовательских изменений добавьте запись в `CHANGELOG.md`
(раздел `Unreleased`).

## Правила кода

Кратко; подробности — в [CONVENTIONS](docs/CONVENTIONS.md) и
[PLATFORMS](docs/PLATFORMS.md).

- **Chromium 53** (webOS 4 — baseline): без `async/await`, `?.`, `??`,
  полей классов, объектного spread, `gap`/`inset`/`grid-gap` в web-коде.
- Никаких default-экспортов и импортов без `.ts`; имена верхнеуровневых
  объявлений уникальны во всём бандле.
- Только дизайн-токены: цвета, размеры, шрифты — из `packages/design/tokens`.
- `packages/core` не знает про платформы и DOM.
- Один модуль — одна папка; общих `utils.ts` / `helpers.ts` нет.
- Строки — через i18n (`packages/i18n/locales/{en,ru}.json`), каталоги
  en/ru обязаны совпадать по ключам.
- Идентификаторы — английские, комментарии и документация — русские.

## Документация и решения

- Новый документ, задание или ADR добавляйте в [INDEX](docs/INDEX.md).
- Архитектурные решения фиксируйте в `docs/adr/` по шаблону
  `0000-template.md`.
- Если менялись команды, структура или процесс — обновите документацию
  в том же PR.

## Безопасность

Не создавайте публичный issue для уязвимости. Порядок описан в
[SECURITY.md](SECURITY.md). Секреты и токены в коммиты не попадают:
`.env`, `secrets/`, `*.jks`, `*.keystore` уже в `.gitignore`.

Если секрет всё же попал в индекс:

```bash
git rm --cached <файл>
```

Затем отзовите и перевыпустите секрет. Удаление файла из последнего
коммита не делает секрет безопасным — история сохраняется.
