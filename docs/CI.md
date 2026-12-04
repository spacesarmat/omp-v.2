# Локальная среда и PR Actions

## Что уже настроено

| Что | Где | Зачем |
| --- | --- | --- |
| Единая проверка | `npm run pr` (= `npm run check`) | те же шаги, что выполняет CI |
| Pre-push хук | `.githooks/pre-push` | не пушить «красный» код |
| GitHub Actions | `.github/workflows/ci.yml` | PR-проверки на стороне GitHub |
| act (опционально) | `.actrc` | запуск workflow локально в Docker |

Установить хук:

```bash
npm run hooks:install     # git config core.hooksPath .githooks
```

Отключить: `git config --unset core.hooksPath`.

## Что проверяет CI

| Джоба | Раннер | Шаги | Локально |
| --- | --- | --- | --- |
| `web` | ubuntu-latest | tokens -> i18n check → тесты ядра → сборка web → дымовой тест | `npm run pr` |
| `android (phone/tv)` | ubuntu-latest | tokens → JDK 17 → Android SDK → Gradle 8.9 → `assembleDebug` | Android Studio / `gradle` |
| `ios` | macos-14 | tokens → XcodeGen → `xcodebuild build` без подписи | только macOS |

Запускается на `push` в `main`, на любом `pull_request` и вручную
(`workflow_dispatch`). Параллельные запуски одной ветки отменяются
(`concurrency`): the group key is `ci-` + `github.ref` - for a PR run that is `refs/pull/<N>/merge` (per-PR, no branch name in the key), for pushes only `refs/heads/main`; so runs of different PRs can never share a group, and a new push only replaces the previous run of its own PR (last push wins).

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

Когда появится `origin`:

```bash
git remote add origin git@github.com:<аккаунт>/omp.git
git push -u origin main
gh pr create --fill
gh run watch
```

После первого прогона включите защиту ветки `main`
(Settings → Branches → Branch protection rules) и отметьте обязательными
статусы: `web`, `android (android-phone)`, `android (android-tv)`, `ios`.

## Что имеет смысл добавить дальше

- Gradle/SPM cache: now fully enabled - cache writes on every branch + `--build-cache` (measured 2026-12-04: Gradle phase 1m54s -> 16s, 19 tasks from cache, whole PR check ~180s -> ~70s);
- отдельная джоба `tokens-freshness`: `npm run tokens && git diff --exit-code` —
  ловит забытую регенерацию (сейчас генерируемые файлы в git не входят);
- линтер Markdown/YAML (`lychee`, `yamllint`) — когда появится CI-бюджет;
- nightly-сборка релизных артефактов (`.ipk`, `.wgt`, `.apk`, `.ipa`).
