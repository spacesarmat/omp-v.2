# Индекс документации

Точка входа в знания проекта. Если добавили документ, задание или ADR —
добавьте ссылку сюда.

## Навигация

| Документ | О чём |
| --- | --- |
| [ARCHITECTURE](ARCHITECTURE.md) | слои, модули, расширения, сборка |
| [PLATFORMS](PLATFORMS.md) | платформы, версии, сборка и запуск |
| [MOBILE_DESIGN](MOBILE_DESIGN.md) | общий шаблон Android и iOS |
| [CONVENTIONS](CONVENTIONS.md) | правила кода, файлов, дизайна |
| [GETTING_STARTED](GETTING_STARTED.md) | первый запуск и локальная работа |
| [CI](CI.md) | PR Actions: локальный прогон, act, GitHub |
| [THIRD_PARTY](THIRD_PARTY.md) | сторонние репозитории и лицензии |
| [GIT_WORKFLOW](GIT_WORKFLOW.md) | локальная работа, GitHub, хуки |
| [KNOWLEDGE](KNOWLEDGE.md) | Obsidian, ADR и граф кода |
| [CONTRIBUTING](../CONTRIBUTING.md) | как участвовать: ветки, коммиты, PR, проверки |
| [SECURITY](../SECURITY.md) | приватный отчёт об уязвимостях |
| [CODE_OF_CONDUCT](../CODE_OF_CONDUCT.md) | правила поведения |
| [CHANGELOG](../CHANGELOG.md) | история изменений |

## Задания

| Документ | О чём |
| --- | --- |
| [tasks/mobile-template.md](tasks/mobile-template.md) | мобильный шаблон Android + iOS (портретный) |
| [tasks/mobile-template-report.md](tasks/mobile-template-report.md) | отчёт по мобильному шаблону |
| [tasks/i18n.md](tasks/i18n.md) | локализация: английский основной, русский перевод |
| [tasks/git-standard.md](tasks/git-standard.md) | Git Standard: файлы, хуки, защита `main`, критерии приёмки |

## Решения (ADR)

| Документ | О чём |
| --- | --- |
| [adr/0000-template.md](adr/0000-template.md) | шаблон нового ADR |
| [adr/0001-knowledge-base-and-skills.md](adr/0001-knowledge-base-and-skills.md) | `docs/`, ADR, Obsidian и граф кода |

## Как поддерживать

- Новый документ — в таблицу «Навигация», новое задание — в «Задания».
- Новое решение — `docs/adr/NNNN-kratkoe-nazvanie.md` и строка в «Решения».
- Ссылки внутри `docs/` делайте относительными: они работают и в git,
  и в Obsidian.
- Не удаляйте устаревшие ADR: меняйте статус и ссылайтесь на заменяющий.
