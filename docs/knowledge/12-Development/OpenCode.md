---
type: tooling
status: active
tags: [tooling, ai-agents, opencode]
---

# OpenCode (управление из Qwen Code)

OpenCode Desktop 2.4.6 с локальной моделью Strata используется как второй агентный контур проекта. Этот документ — рецепт запуска и делегирования задач OpenCode из Qwen Code (вариант «Qwen Code → OpenCode»). Связка OpenCode → Penpot описана в [[12-Development/Penpot MCP|Penpot MCP]].

## Установка и доступ

- Desktop: `%LOCALAPPDATA%\Programs\ai.opencode.desktop\` (Tauri-приложение), CLI: `...\resources\opencode-cli.exe` (`opencode v2.4.6`).
- В PATH сам не прописан; добавлен shim `C:\Users\ANDYBUM\.local\bin\opencode.cmd`, транслирующий вызовы в CLI. Каталог `.local\bin` уже был в PATH user-уровня.
- Глобальный конфиг: `~\.config\opencode\opencode.json` — модель по умолчанию `strata/...` (OpenAI-совместимый сервер на `127.0.0.1:8080`), плагины `secret-guard` и `superpowers`, MCP `github`/`browse`/`deepl`/`lazyweb`. Проектный `opencode.jsonc` — в `.gitignore` (MCP-ключ Penpot).

## Проверенные режимы запуска (2026-12-08)

1. **Standalone (одноразовая задача, без фонового сервиса):**
   `opencode run --standalone --archived --format json "<промпт>"`
   Работает из каталога проекта; `--format json` даёт NDJSON-события с `sessionID`; прогон с коротким промптом занял ~1 с, `cost:0` (локальная модель).
2. **Итеративная сессия:** session ID берётся из JSON первого прогона → `opencode run --session <id> "<уточнение>"` (есть `--continue`, `--fork`).
3. **HTTP-сервер для scripted-задач:** `opencode serve --port 4096` → API (`/doc`, `/app` отвечают 200) и клиент `opencode run --server http://127.0.0.1:4096 ...`.
   **Важно:** сервер требует пароль. Если `OPENCODE_PASSWORD` не задан, `serve` генерирует случайный и печатает его в stderr — то есть секрет попадает в логи; для управления из скриптов задавать `OPENCODE_PASSWORD` явно и не светить значение. Привязка — только `127.0.0.1`.

## Правила для двух агентных контуров

- Писательские задачи OpenCode запускать только с `--worktree <name>` (встроенная изоляция git worktree) или в отдельном worktree вручную; в общем дереве одновременно работает один писатель (правило координации: [[12-Development/Engineering Workflow|Engineering Workflow]]).
- `--auto` снимает permission-проверки OpenCode — только внутри отдельного worktree и по явному решению на задачу.
- В основном клоне без изоляции — только read-only формулировки (анализ, поиск по коду, генерация текста в stdout).
- Артефакты контура OpenCode: планы `~\.opencode\plan\*.md`, журналы SDD `.superpowers\sdd\<plan>\` в корне репозитория (внутри worktree этого каталога нет).

## Ограничения

- Локальная LLM text-only: агентные прогоны через OpenCode не видят изображения (см. [[12-Development/Penpot MCP|Penpot MCP]]).
- Способность локальной модели держать длинные многошаговые агентные задачи — под наблюдением; короткие прогоны стабильны, качество на больших задачах фиксировать по мере накопления прогонов.

Смежное: [[13-AI-Agents/Agent Operating Rules|Agent Operating Rules]].
