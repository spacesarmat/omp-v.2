# Локальная среда и PR Actions

## Что уже настроено

| Что | Где | Зачем |
| --- | --- | --- |
| Единая проверка | `npm run pr` (= `npm run check`) | те же шаги, что выполняет CI |
| Git-хуки | `.githooks/` | `pre-commit` — секреты, `commit-msg` — формат, `pre-push` — тесты |
| GitHub Actions | `.github/workflows/ci.yml` | PR-проверки на стороне GitHub |
| act (опционально) | `.actrc` | запуск workflow локально в Docker |

Установить хуки и шаблон коммита:

```bash
npm run hooks:install     # core.hooksPath=.githooks, commit.template=.gitmessage
```

Отключить: `git config --unset core.hooksPath; git config --unset commit.template`.

## Что проверяет CI

| Джоба | Раннер | Шаги | Локально |
| --- | --- | --- | --- |
| `web` | ubuntu-latest | tokens -> i18n check → тесты ядра → сборка web → дымовой тест | `npm run pr` |
| `android (phone/tv)` | ubuntu-latest | tokens → JDK 17 → Android SDK → Gradle 8.9 → `assembleDebug` | Android Studio / `gradle` |
| `ios` | macos-latest | tokens → XcodeGen → `xcodebuild build` без подписи | только macOS |

Запускается на `push` в `main`, на любом `pull_request` и вручную
(`workflow_dispatch`). Параллельные запуски одной ветки отменяются
(`concurrency`).

## Вариант 1. Локально без Docker (рекомендуется)

```bash
npm run pr
```

Проверяет всё, что доступно на Windows/Linux: токены, юнит-тесты ядра,
сборку webOS/Tizen и исполнение бандлов в мини-DOM. Android и iOS локально
проверяются своими инструментами (Android Studio, Xcode) — их нет в этом
скрипте, потому что для них нужны SDK.

Плюсы: работает офлайн, занимает секунды, ничего не устанавливает.

## Вариант 2. act — GitHub Actions в Docker

Нужны Docker Desktop и [act](https://github.com/nektos/act).

```bash
winget install nektos.act        # Windows
brew install act                 # macOS
```

Docker Desktop должен быть запущен. Затем из корня:

```bash
act -j web                # одна джоба
act pull_request          # весь workflow, кроме ios
act -l                    # список джоб
```

Конфигурация уже в `.actrc` (образ `catthehacker/ubuntu:act-latest`,
архитектура `linux/amd64`).

Ограничения:

- `ios` не запускается: act не эмулирует macOS;
- `android` требует Android SDK внутри контейнера — первый запуск скачает
  тяжёлый образ, а SDK придётся ставить отдельным шагом; для быстрой проверки
  проще локальный Gradle;
- образы скачиваются из сети, поэтому в офлайн-среде act бесполезен.

## Вариант 3. Проверки на GitHub

```bash
git push -u origin feat/ваша-ветка
gh pr create --fill
gh run watch
```

Защита ветки `main` настраивается один раз:
Settings → Branches → Branch protection rules. Обязательные статусы:
`web (токены, тесты, сборка)`, `android (android-phone)`,
`android (android-tv)`, `ios (сборка)`. Пошагово — в
[tasks/git-standard.md](tasks/git-standard.md), раздел 6.

## Что имеет смысл добавить дальше

- кэш Gradle/SPM уже частично покрыт `gradle/actions/setup-gradle`;
- отдельная джоба `tokens-freshness`: `npm run tokens && git diff --exit-code` —
  ловит забытую регенерацию (сейчас генерируемые файлы в git не входят);
- линтер Markdown/YAML (`lychee`, `yamllint`) — когда появится CI-бюджет;
- nightly-сборка релизных артефактов (`.ipk`, `.wgt`, `.apk`, `.ipa`).
