---
type: workflow
status: proposed
tags: [workflow]
---

# Engineering Workflow

1. Idea — записать проблему/идею.
2. Research — изучить код, аналоги и ограничения.
3. Design — спецификация, contracts, диаграммы, ADR.
4. Approve — получить подтверждение владельца для архитектурных решений.
5. Issue — GitHub Issue с критериями приёмки.
6. Implement — отдельная ветка, ограниченный scope.
7. Verify — адресные тесты, CI и платформенные проверки.
8. Review — PR review и проверка документации.
9. Release — релиз по принятому процессу.
10. Learn — обновить Dashboard, каталог и roadmap.

Экранний дизайн и подключение AI-агентов к дизайн-инструменту: [[Penpot MCP]]. Управление OpenCode из Qwen Code и изоляция двух агентных контуров (worktree на писателя): [[OpenCode]].

Не совмещать несвязанный cleanup/refactor с feature без необходимости. Obsidian хранит знания; GitHub управляет задачами, review и релизами.
