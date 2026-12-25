---
type: tooling
status: active
tags: [tooling, ai-agents, superpowers, skills]
---

# Superpowers

[obra/superpowers](https://github.com/obra/superpowers) — набор skills и методология разработки для AI-агентов (brainstorming → writing-plans → worktrees → subagent-driven-development / executing-plans → TDD → code review → finishing-a-development-branch). Устанавливается отдельно для каждого клиента.

## Состояние установки в этом окружении (2026-12-25)

- **Claude Code**: плагин `superpowers@superpowers-dev` v6.3.0, scope user, enabled (`claude plugin list`).
- **OpenCode**: плагин `superpowers` из `~/.config/opencode/node_modules/superpowers`, подключён в глобальном `~/.config/opencode/opencode.json` (список `plugin`). В проектном `opencode.jsonc` не дублируется.
- **Codex CLI**: плагин `superpowers@openai-api-curated`, установлен через `codex plugin add superpowers@openai-api-curated` (кэш `~/.codex/plugins/cache/openai-api-curated/superpowers/981b02c0`), `codex plugin list` → `installed, enabled`.
- **Qwen Code**: расширение `superpowers` v7.1.0 из `https://github.com/obra/superpowers` (тип git, origin Gemini), установлено через `qwen extensions install obra/superpowers`; `qwen extensions list` → включено, 14 навыков, контекстный файл `~/.qwen/extensions/superpowers/GEMINI.md`.

## Penpot MCP (смежное)

Penpot MCP уже описан в [[12-Development/Penpot MCP|Penpot MCP]] и работает в OpenCode (проектный `opencode.jsonc`) и Qwen Code (`~/.qwen/settings.json`, `PENPOT_MCP_URL`). 2026-12-25 дополнительно подключён:

- **Claude Code**: user-scope сервер `penpot` в `~/.claude.json` с URL из `opencode.jsonc` (`https://design.penpot.app/mcp/stream?userToken=<MCP key>`). Вход через OAuth в Claude Code не сработал (`SDK auth failed: JSON Parse error`), поэтому используется URL с ключом — официально поддерживаемый вариант.
- **Codex CLI**: глобальный `[mcp_servers.penpot]` в `~/.codex/config.toml` с тем же URL. `codex mcp list` показывает `Not logged in` (OAuth-статус), но сервер принимает запросы: проверочный `initialize` к URL с ключом вернул HTTP 200 и `serverInfo: penpot 1.0.0`.

Ключ MCP хранится только в локальных конфигах (`opencode.jsonc` в `.gitignore`, `~/.claude.json`, `~/.codex/config.toml`), в репозиторий не коммитится.

## Проверка

- Claude Code: `claude plugin list` → `superpowers@superpowers-dev` enabled; `claude mcp get penpot` → Connected.
- Codex: `codex plugin list` → `superpowers ... installed, enabled`; `codex mcp list` → `penpot enabled`.
- Qwen Code: `qwen extensions list` → `superpowers 7.1.0`, enabled.
- OpenCode: плагин в `~/.config/opencode/opencode.json`; проект Penpot MCP описан в [[12-Development/Penpot MCP|Penpot MCP]].

Смежное: [[12-Development/Greptile MCP|Greptile MCP]], [[12-Development/OpenCode|OpenCode]], [[12-Development/Penpot MCP|Penpot MCP]], [[13-AI-Agents/Agent Operating Rules|Agent Operating Rules]].
