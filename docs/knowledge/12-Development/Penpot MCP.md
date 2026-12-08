---
type: tooling
status: active
tags: [tooling, design, ai-agents, penpot]
---

# Penpot MCP

Penpot MCP server (официальный SaaS `design.penpot.app`) подключает AI-агентов (OpenCode) к дизайн-файлам Penpot: чтение структуры (страницы, слои, компоненты, токены) и запись (создание элементов, стили, генерация CSS/HTML из раскладок, экспорт ассетов).

## Подключение в этом репозитории

- Сервер `penpot` описан в проектном конфиге `opencode.jsonc` (корень репозитория): `type: remote`, URL `https://design.penpot.app/mcp/stream?userToken=<MCP key>`, `oauth: false`.
- `opencode.jsonc` находится в `.gitignore`: MCP-ключ не коммитится. Ключ генерируется в Penpot: Your account → Integrations → MCP Server; показывается один раз; Regenerate отзывает старый и требует обновления конфига.
- Ключ считается секретом: не класть его в чаты, логи, коммиты и скриншоты.
- Доступ к конкретному файлу появляется только через вкладку браузера с открытым файлом Penpot и активной сессией (MCP → Connect); каждая вкладка — отдельная сессия со своим ID. Вкладку держать активной (закреплённая вкладка или Chrome keep-alive), иначе сессия отваливается.

## Операционный quirk

На SaaS-билде по состоянию на 2026-12 автовыбор сессии не работает: вызовы `execute_code` обязаны передавать явный `sessionId`; без него код исполняется в пустом серверном контексте (`ReferenceError: Unknown identifier 'penpot'`). Session ID меняется при переподключении вкладки — скопировать заново из меню MCP (Copy session ID).

## Проверка (2026-12-08)

Связь end-to-end подтверждена read-only зондами: OpenCode → MCP-сервер → сессия → файл «Новый файл 1» / Page 1. `git check-ignore` подтверждает, что конфиг вне git; `secret_scan` по репозиторию — без секретов.

## Ограничения и правила

- Начинать с read-only запросов; запись в дизайн — только мелкими обратимыми шагами; конфликты save и откаты инструмент сообщает сам.
- Локальная LLM в этом окружении text-only: изображения из `export_shape` моделью не видятся; доступны структурные и текстовые задачи (слои, токены, компоненты, CSS/HTML из структуры).
- Дизайн-решения соответствуют [[10-UX/UI Principles|UI/UX Principles]]: phone — touch-first; обязательны states loading/empty/error/offline/restricted и accessibility.

Смежное: [[12-Development/Engineering Workflow|Engineering Workflow]], [[12-Development/OpenCode|OpenCode]], [[13-AI-Agents/Agent Operating Rules|Agent Operating Rules]].