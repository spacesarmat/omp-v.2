# История изменений

Формат — [Keep a Changelog](https://keepachangelog.com/ru/1.1.0/),
версии — [Semantic Versioning](https://semver.org/lang/ru/).
Запись добавляется в тот же Pull Request, что и изменение.

## [Unreleased]

### Добавлено

- Git Standard: `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`,
  `CHANGELOG.md`, `.gitmessage`, `CODEOWNERS`, шаблоны issue, Dependabot.
- Проектная база знаний: `docs/INDEX.md`, `docs/KNOWLEDGE.md`, ADR,
  интеграция Obsidian и графа кода (graphify).
- Проектные скиллы OpenCode в `.opencode/skills/`.
- Ограничение набора навыков в `.opencode/opencode.json`: проектные `omp-*`
  плюс `graphify`, `opencode`, `skill-creator`, `browser`; остальные скрыты.
- Хуки `.githooks/pre-commit` (явные секреты в staged-изменениях) и
  `.githooks/commit-msg` (Conventional Commits).
- Локальный плагин OpenCode `secret-guard` (вне репозитория).

### Изменено

- `.gitattributes`: расширены бинарные типы (`.apk`, `.aab`, `.wgt`, `.ipk`,
  `.tpk`, архивы, PDF), `*.sh` и `gradlew` зафиксированы как LF.
- `.editorconfig`: правила для Java, Kotlin, Swift, YAML, XML, shell и
  Windows-скриптов.
- `.gitignore`: временные файлы, покрытие тестов, локальный кэш.
- `package.json`: лицензия MIT, как в `LICENSE`.
- CI: в джобу `web` добавлена проверка каталогов локализации
  (`npm run i18n -- --check`).
- Настройки GitHub: защита `main` (PR, обязательные проверки, запрет force
  push и удаления), Dependabot alerts и security updates включены
  (`docs/tasks/git-standard.md`, раздел 6).

## [0.1.0] - 2026-12-03

Первый каркас проекта.

### Добавлено

- Ядро `@omp/core`: платформа, реестр модулей, события, конфиг, логгер,
  хранилище.
- Дизайн-токены `@omp/design` с генерацией в CSS, Android XML, Kotlin, Swift.
- Общий мобильный шаблон Android (Compose) и iOS (SwiftUI).
- ТВ-UI с пространственной навигацией для Android TV, webOS и Tizen.
- Каркасы приложений: Android Phone/Tablet, Android TV, iOS, webOS, Tizen.
- Подключение сторонних репозиториев (`vendor/`) и расширений
  (`extensions/`).
- Инструменты: сборка web, dev-сервер, генератор модулей, тесты, CI,
  документация.

Ссылки на сравнение версий добавляются, когда появляется первый git-тег.
