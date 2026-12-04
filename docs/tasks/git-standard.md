# Задание: единый Git Standard репозитория

Статус: внедрено в этом репозитории, ручные настройки GitHub — за владельцем.
Дата: 2026-12-04.

## 1. Цель

Привести репозиторий OMP v2 к предсказуемому стандарту работы с git:
одинаковые правила для коммитов, веток, PR и релизов; меньше случайного
мусора и секретов в истории; понятные точки входа для нового участника.

Задача не меняет код приложений, контракты, дизайн-токены и сборку. Все
изменения — инфраструктура и документация.

## 2. Границы

Входит:

- файлы правил в корне репозитория и `.github/`;
- локальные git-хуки и их установка;
- описание правил в `docs/` и в `CONTRIBUTING.md`;
- настройки, которые можно закоммитить (Dependabot, CODEOWNERS, шаблоны).

Не входит:

- настройки репозитория на GitHub (branch protection, secret scanning) —
  они делаются в веб-интерфейсе, см. раздел 6;
- переписывание истории, теги и релизы;
- универсальный шаблон для других репозиториев — отдельный следующий шаг
  (раздел 9);
- добавление npm-зависимостей и сетевых вызовов: проект остаётся
  самодостаточным.

## 3. Исходное состояние

Проверено перед изменениями.

| Есть | Чего не хватало |
| --- | --- |
| `.gitignore`, `.gitattributes`, `.editorconfig` | правила для `.apk`/`.wgt`/`.ipk`/архивов, Java/Swift/YAML/XML |
| `LICENSE` (MIT) | `package.json` указывал `UNLICENSED` |
| `README.md`, PR-шаблон, CI, pre-push хук | `CONTRIBUTING`, `SECURITY`, `CODE_OF_CONDUCT`, `CHANGELOG` |
| `.githooks/pre-push` | проверки формата коммита и секретов |
| remote `origin` на GitHub | защита `main`, обязательные проверки, secret scanning |
| — | `CODEOWNERS`, шаблоны issue, Dependabot, `.gitmessage` |

## 4. Что внедрено

### 4.1 Правила и документация

| Файл | Назначение |
| --- | --- |
| `CONTRIBUTING.md` | требования, первая настройка, ветки, коммиты, PR, правила кода |
| `SECURITY.md` | приватный канал отчёта об уязвимостях, область действия, действия при утечке секрета |
| `CODE_OF_CONDUCT.md` | правила поведения (Contributor Covenant 2.1, CC BY 4.0) |
| `CHANGELOG.md` | Keep a Changelog + SemVer, раздел `Unreleased` |
| `.gitmessage` | шаблон сообщения коммита с типами и областями |
| `docs/CONVENTIONS.md` | уточнено: тема коммита по-русски, с маленькой буквы, без точки |

### 4.2 GitHub-файлы

| Файл | Назначение |
| --- | --- |
| `.github/CODEOWNERS` | владелец ревью по путям (по умолчанию и по платформам) |
| `.github/ISSUE_TEMPLATE/bug_report.yml` | форма отчёта об ошибке: платформа, версия, шаги, логи |
| `.github/ISSUE_TEMPLATE/feature_request.yml` | форма предложения: проблема, решение, границы |
| `.github/ISSUE_TEMPLATE/config.yml` | отключены пустые issue, ссылки на SECURITY и документацию |
| `.github/dependabot.yml` | ежемесячные обновления GitHub Actions и Gradle (npm-зависимостей нет) |

### 4.3 Локальные хуки

Устанавливаются командой `npm run hooks:install` (она же задаёт
`commit.template`).

| Хук | Что проверяет | Как обойти |
| --- | --- | --- |
| `pre-commit` | явные секреты в staged-изменениях: приватные ключи, AWS, GitHub, Slack, Google, OpenAI-подобные ключи | `git commit --no-verify` |
| `commit-msg` | формат Conventional Commits, предупреждение о теме длиннее 72 символов | `git commit --no-verify` |
| `pre-push` | `npm run check` | `git push --no-verify` |

`pre-commit` печатает только название правила, а не значение секрета. Это
страховка для локальных коммитов, а не замена GitHub Secret scanning:
история и удалённые копии требуют отдельной реакции (см. `SECURITY.md`).

### 4.4 Форматы файлов

- `.gitattributes`: `* text=auto eol=lf`, LF для `*.sh`, `gradlew`,
  `.githooks/*`, CRLF для `*.bat`, `*.cmd`, `*.ps1`; бинарными помечены
  изображения, шрифты, архивы, APK/AAB, WGT/IPK/TPK, JAR, keystore, PDF.
- `.editorconfig`: 2 пробела по умолчанию, 4 для Java/Kotlin/Swift, 4 для XML,
  LF везде, кроме Windows-скриптов.
- `.gitignore`: временные файлы, покрытие тестов, локальный кэш; уже
  исключены `.env`, `secrets/`, ключи подписи, `dist/`, сгенерированные
  каталоги, `graphify-out/`, `docs/.obsidian/`.

## 5. Правила

### Коммиты

```
<тип>(<область>): <краткое описание>
```

Типы: `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`,
`ci`, `chore`. Области: `core`, `design`, `i18n`, `webos`, `tizen`,
`android-phone`, `android-tv`, `ios`, `docs`, `ci`, `tools`, `repo`.

Описание — по-русски, с маленькой буквы, без точки в конце. Один коммит —
одно законченное изменение. Ломающие изменения — `BREAKING CHANGE:` в футере.

### Ветки

`main` — стабильная, только через Pull Request. Рабочие ветки:
`feat/*`, `fix/*`, `docs/*`, `test/*`, `ci/*`, `chore/*`; при необходимости —
`hotfix/*` и `release/*`. `develop` не используется: команда маленькая,
достаточно короткоживущих веток.

### Pull Request

Шаблон `.github/pull_request_template.md`: что изменено, платформы,
`npm run check`, проверка на устройстве, токены, документация. Для
пользовательских изменений — запись в `CHANGELOG.md` (`Unreleased`).

### Релизы

- Версия по SemVer, тег `vX.Y.Z` на коммите в `main`.
- `CHANGELOG.md` переносит записи из `Unreleased` в раздел версии.
- `package.json` и тег должны совпадать.
- Теги и релизы пока не создавались; первый тег — `v0.1.0`.

## 6. Настройки GitHub

Из репозитория не коммитятся, применяются через API или веб-интерфейс.
Состояние на 2026-12-04 проверено через `gh api` и **уже применено**:

| Настройка | Состояние |
| --- | --- |
| Репозиторий | публичный, `spacesarmat/omp-v.2`, ветка `main` |
| Защита `main` | включена: только PR, обязательные проверки, запрет force push и удаления, правила действуют и для администраторов |
| Обязательные проверки | `web (токены, тесты, сборка)`, `android (android-phone)`, `android (android-tv)`, `ios (сборка)` |
| Актуальность ветки | требуется перед merge (`strict`) |
| Апрувы | 0 (можно мержить собственный PR), устаревшие апрувы сбрасываются |
| Secret scanning | включён |
| Push protection | включён |
| Dependabot alerts | включены |
| Dependabot security updates | включены, не на паузе |
| Secret scanning: non-provider patterns | OFF - API write rejected for this account, UI-only (Settings -> Code security) |
| Secret scanning: validity checks | OFF - likewise, UI-only |
| Actions | `allowed_actions=selected` - GitHub-owned + `android-actions/setup-android@*`, `gradle/actions/setup-gradle@*` |

Параметры защиты `main` (повторное применение идемпотентно):

```bash
cat > protection.json <<'JSON'
{
  "required_status_checks": {
    "strict": true,
    "contexts": [
      "web (токены, тесты, сборка)",
      "android (android-phone)",
      "android (android-tv)",
      "ios (сборка)"
    ]
  },
  "enforce_admins": true,
  "required_pull_request_reviews": {
    "required_approving_review_count": 0,
    "dismiss_stale_reviews": true,
    "require_code_owner_reviews": false
  },
  "restrictions": null,
  "allow_force_pushes": false,
  "allow_deletions": false,
  "required_conversation_resolution": true
}
JSON
gh api -X PUT repos/spacesarmat/omp-v.2/branches/main/protection \
  --input protection.json
rm -f protection.json
```

```bash
# Dependabot alerts и security updates
gh api -X PUT repos/spacesarmat/omp-v.2/vulnerability-alerts
gh api -X PUT repos/spacesarmat/omp-v.2/automated-security-fixes
```

```bash
# Restrict GitHub Actions sources (applied 2026-12-04, verified by rerun)
cat > actions-perm.json <<'JSON'
{ "enabled": true, "allowed_actions": "selected" }
JSON
cat > selected-actions.json <<'JSON'
{
  "github_owned_allowed": true,
  "verified_allowed": false,
  "patterns_allowed": [
    "android-actions/setup-android@*",
    "gradle/actions/setup-gradle@*"
  ]
}
JSON
gh api -X PUT repos/spacesarmat/omp-v.2/actions/permissions \
  --input actions-perm.json
gh api -X PUT repos/spacesarmat/omp-v.2/actions/permissions/selected-actions \
  --input selected-actions.json
rm -f actions-perm.json selected-actions.json
```

Осталось включить вручную в **Settings → Code security**, если политика
организации это позволяет:

1. **Secret scanning: non-provider patterns** — дополнительные шаблоны
   (пароли в конфигах, токены внутренних систем).
2. **Secret scanning: validity checks** — проверка, что найденный ключ
   действительно активен.
3. **Code owners** — «Require review from Code Owners», когда появятся
   несколько участников и апрувы станут обязательными.

Проверка после настройки: прямой `git push origin main` отклоняется, PR без
зелёного CI — не mergable, а новые уязвимости зависимости приходят как
Dependabot alerts/PR.

## 7. Критерии приёмки

```bash
npm run hooks:install       # core.hooksPath=.githooks, commit.template=.gitmessage
npm run check               # токены, i18n, тесты, сборка web, smoke

# формат коммита
git commit --allow-empty -m "плохое сообщение"   # должен упасть
git commit --allow-empty -m "chore(repo): проверка стандарта"  # должен пройти

# секреты (значение не печатается)
printf 'key=AKIA%s\n' 'ABCDEFGHIJKLMNOP' > leak.txt
git add leak.txt
git commit -m "chore(repo): проверка"            # должен упасть
git restore --staged leak.txt && rm leak.txt
```

Ожидается: `npm run check` зелёный; битые коммиты и явные секреты
блокируются; сообщения хуков не содержат значений секретов.

## 8. Откат

Все изменения — новые файлы и правки конфигурации, код приложений не
затронут.

```bash
git config --unset core.hooksPath      # выключить хуки
git config --unset commit.template     # выключить шаблон коммита
```

Настройки GitHub откатываются в веб-интерфейсе.
Rollback = `git revert` of the commits this PR adds, not a bulk `rm`.
Files that already existed before this PR stay in the repository:
`.github/workflows/ci.yml`, `.github/pull_request_template.md`, `.githooks/pre-push`.

## 9. Следующие шаги

1. **Универсальный набор шаблонов.** Вынести общие файлы (`.gitattributes`,
   `.editorconfig`, `.gitmessage`, `CONTRIBUTING`, `SECURITY`, шаблоны
   issue/PR) в отдельный репозиторий-шаблон с вариантами для TypeScript,
   Python, Go, Android и Swift. В этом репозитории оставить только
   проектные значения: типы, области, платформы, команды.
2. **Gitea.** Логика та же; заменить GitHub Actions на Gitea Actions или
   оставить CI как есть, а branch protection настроить в Gitea. Ссылки на
   `github.com` в `SECURITY.md` и шаблонах заменить на адрес Gitea.
3. **Релизы.** Первый тег `v0.1.0`, затем правило: тег только на зелёном
   `main`, артефакты — из CI.
4. **CI и `npm run check`.** Свести шаги CI к одной команде, чтобы локальная
   и удалённая проверки не расходились.
5. **Подпись коммитов (опционально).** SSH-подпись (`gpg.format=ssh`) и
   проверка подписи в защите ветки — когда появится несколько участников.
6. **Secret scanning advanced toggles.** `secret_scanning_non_provider_patterns`
   and `secret_scanning_validity_checks` cannot be enabled through the repository
   settings API (the API rejects these writes; we keep `enforce_admins` on and
   do not use admin bypass). Basic secret push protection is enabled; these two
   toggles need a human in the settings UI.
7. **CI flakiness observed during this stack, not code defects.** One sibling
   run hit a transient Maven resolution error (Could not find
   org.jetbrains.kotlin:kotlin-reflect:1.9.23) and one iOS job was cancelled by
   macOS runner capacity with no build logs. Both went green via
   `gh run rerun --failed` with no source change; rerun is the first response
   to such failures, not a recode.
