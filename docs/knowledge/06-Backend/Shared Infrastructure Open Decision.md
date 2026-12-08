---
type: architecture-question
status: research
tags: [backend, infrastructure]
---

# Shared Infrastructure — Open Decision

Варианты:
- A — один экземпляр каждого сервиса;
- B — общий пул экземпляров;
- C — гибрид.

Критерии: стоимость, изоляция, производительность, очереди, масштабирование, отказоустойчивость, квоты, fair scheduling, региональность, egress и observability.

**Решение не принято.** Не считать рекомендацию агента утверждением пользователя. Подготовить ADR с оценкой вариантов.
