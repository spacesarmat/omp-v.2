---
type: architecture-question
status: decided
tags: [backend, infrastructure]
---

# Shared Infrastructure — Open Decision

Варианты:
- A — один экземпляр каждого сервиса;
- B — общий пул экземпляров;
- C — гибрид.

Критерии: стоимость, изоляция, производительность, очереди, масштабирование, отказоустойчивость, квоты, fair scheduling, региональность, egress и observability.

**Решение зафиксировано в ADR-007 (модель C - гибрид).**
