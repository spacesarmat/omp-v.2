# Git: локальная работа и переход на GitHub

Репозиторий уже инициализирован локально (ветка `main`, первый коммит).
Удалённый репозиторий не подключён — это делается одной командой, когда
понадобится.

## Подключить GitHub

```bash
# вариант 1: SSH (рекомендуется)
git remote add origin git@github.com:<аккаунт>/omp.git

# вариант 2: HTTPS + personal access token
git remote add origin https://github.com/<аккаунт>/omp.git

git push -u origin main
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

- `main` — рабочая ветка, в неё попадает только проверенный код;
- `feat/<тема>` — новая функциональность (`feat/player-module`);
- `fix/<тема>` — исправления (`fix/webos-back-key`);
- `chore/<тема>` — инфраструктура, сборка, документация.

```bash
git switch -c feat/player-module
# работа...
npm run check
git add -A
git commit -m "feat(player): каркас модуля плеера"
git push -u origin feat/player-module
```

Слияние — через Pull Request в `main` (CI проверит сборку и тесты). Если
работаете один, допустим быстрый вариант: `git switch main && git merge --ff-only feat/...`.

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
git rm -r --cached vendor/<name>    # если vendor/ попал в индекс
```

Note on `git rm -r --cached vendor/<name>`: it is only for files under
`vendor/` that were accidentally staged as regular files. Never run it
against a correctly connected submodule: that removes the submodule gitlink
from the index, and after the commit a fresh clone will no longer receive
the submodule via `git submodule update`. A properly connected submodule
must keep its gitlink entry (verify with `git ls-files -s vendor/<name>`:
the mode must be `160000`).
