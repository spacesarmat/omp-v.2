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

## Мост OpenCode → Qwen Code (чат с Qwen из интерфейса OpenCode)

С 2026-12-08 в глобальный конфиг OpenCode добавлены плагин `./plugins/qwen-bridge` и первичный агент `qwen` (релей; `edit`/`shell` агенту запрещены). Откат — убрать плагин и агента из `~\.config\opencode\opencode.json` (бэкап `opencode.json.bak-20261209-qwen-bridge`) и удалить каталог плагина.

- Как это работает: агент `qwen` передаёт каждое сообщение пользователя инструменту `qwen`; тот обращается к HTTP-API демона Qwen Code (`127.0.0.1:4170`): `POST /session` (attach к общей сессии workspace) → подписка SSE `GET /session/:id/events` → `POST /session/:id/prompt` (ответ `202` с `promptId`) → сбор `agent_message_chunk` до `turn_complete`.
- Цели по умолчанию (переопределяются env процесса `opencode`): `QWEN_BRIDGE_URL` = `http://127.0.0.1:4170`; `QWEN_BRIDGE_CWD` = `C:/Users/ANDYBUM/Projects/omp v.2`. При `sessionScope: single` это та же живая сессия, что открыта в Web Shell, — сообщения из OpenCode попадают в текущий диалог.
- Использование: выбрать агента `qwen` при создании сессии в OpenCode Desktop/TUI либо CLI: `opencode run --agent qwen "…"`.
- Проверено 2026-12-08: юнит `ask.mjs` (`BRIDGE-OK`, ~2 с) и полный релей `opencode run --agent qwen` (`RELAY-OK`, `stopReason: end_turn`) — целевой workspace `omp`, чтобы не создавать взаимное ожидание с активным ходом основной сессии.

Ограничения моста:
- Пока активный ход Qwen Code не завершён, сообщение из OpenCode встаёт в очередь (до 5 промптов); синхронный вызов моста изнутри активного хода той же сессии даёт взаимное ожидание до таймаута (`QWEN_BRIDGE_TIMEOUT_MS`, по умолчанию 600 с).
- Запросы разрешений (permission) мост не голосует — их нужно закрыть в Web Shell (first-responder).
- Локальная Strata-модель релея иногда делает лишние шаги (code-mode `search` перед вызовом) — задержка на ход.

## Правила для двух агентных контуров

- Писательские задачи OpenCode запускать только с `--worktree <name>` (встроенная изоляция git worktree) или в отдельном worktree вручную; в общем дереве одновременно работает один писатель (правило координации: [[12-Development/Engineering Workflow|Engineering Workflow]]).
- `--auto` снимает permission-проверки OpenCode — только внутри отдельного worktree и по явному решению на задачу.
- В основном клоне без изоляции — только read-only формулировки (анализ, поиск по коду, генерация текста в stdout).
- Артефакты контура OpenCode: планы `~\.opencode\plan\*.md`, журналы SDD `.superpowers\sdd\<plan>\` в корне репозитория (внутри worktree этого каталога нет).

## Ограничения

- Локальная LLM text-only: агентные прогоны через OpenCode не видят изображения (см. [[12-Development/Penpot MCP|Penpot MCP]]).
- Способность локальной модели держать длинные многошаговые агентные задачи — под наблюдением; короткие прогоны стабильны, качество на больших задачах фиксировать по мере накопления прогонов.

Смежное: [[13-AI-Agents/Agent Operating Rules|Agent Operating Rules]].
