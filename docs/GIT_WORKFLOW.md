# Git: локальная работа и GitHub

Репозиторий подключён к GitHub: `origin` →
<https://github.com/spacesarmat/omp-v.2>. Основная ветка — `main`, изменения
попадают в неё через Pull Request. Полный стандарт репозитория — в
[CONTRIBUTING](../CONTRIBUTING.md) и [tasks/git-standard.md](tasks/git-standard.md).

## Первый клон

```bash
git clone https://github.com/spacesarmat/omp-v.2.git
cd omp-v.2
npm run hooks:install      # хуки и шаблон коммита
npm run check
```

Для SSH-доступа:

```bash
git remote set-url origin git@github.com:spacesarmat/omp-v.2.git
```

Проверка:

```bash
git remote -v
git status
```

Отключить удалённый репозиторий (вернуться к полностью локальной работе):

```bash
git remote remove origin
```

## Ветки

- `main` — стабильная ветка, только через Pull Request и зелёный CI;
- `feat/<тема>` — новая функциональность (`feat/player-module`);
- `fix/<тема>` — исправления (`fix/webos-back-key`);
- `docs/<тема>`, `test/<тема>`, `ci/<тема>` — документация, тесты, CI;
- `chore/<тема>` — инфраструктура и сборка.

Полный список и правила — в [CONTRIBUTING](../CONTRIBUTING.md).

```bash
git switch -c feat/player-module
# работа...
npm run check
git add -A
git commit -m "feat(player): каркас модуля плеера"
git push -u origin feat/player-module
```

Сообщение коммита проверяет хук `commit-msg` (Conventional Commits), а
staged-изменения — `pre-commit` (явные секреты). Включить оба:

```bash
npm run hooks:install
```

Слияние — через Pull Request в `main` (CI проверит сборку и тесты). Прямой
push в `main` блокируется защитой ветки на GitHub; осознанный обход — только
через правила репозитория, не через `--force`.

## Что не попадает в git

- `node_modules/`, `dist/`, `packages/design/build/` — генерируется командами;
- `build/`, `.gradle/`, `local.properties` — Android;
- `vendor/*` — только ссылки и `vendor/vendor.json`;
- `.env`, `secrets/`, ключи подписи (`*.jks`, `*.keystore`).

Проверить перед коммитом:

```bash
git status --short
git check-ignore -v dist/webos/bundle.js
```

## Submodules (сторонние репозитории)

```bash
git clone --recurse-submodules <url>       # клонирование с вендорами
git submodule update --init --recursive    # после обычного клона
git submodule update --remote vendor/<name> # обновить вендор (осознанно)
```

Ссылка на коммит вендора коммитится вместе с проектом — сборка воспроизводима.

## Большие файлы

Постеры, шрифты и видео в репозиторий не добавляйте: для ассетов используйте
CDN или Git LFS:

```bash
git lfs install
git lfs track "*.psd" "*.mp4"
```

Иконки (`*.png` до 200 КБ) коммитятся как есть.

## CI

`.github/workflows/ci.yml` запускается на push в `main`, на pull request и
вручную: три группы джоб — `web` (токены, тесты, сборка web, дымовой тест),
`android` (matrix phone/tv, Gradle 8.9) и `ios` (macos-14, XcodeGen +
`xcodebuild` без подписи). Внешние npm-зависимости не нужны.

Локально те же проверки: `npm run pr` (web) и `npm run hooks:install` для
pre-push хука. Подробно про act, Docker и обязательные статусы —
[docs/CI.md](CI.md).

## Полезные команды

```bash
git log --oneline --graph --decorate -20
git diff --stat
git stash push -m "wip"
git restore <file>            # отменить правки в файле
git rm -r --cached vendor/    # если vendor/ попал в индекс
```
