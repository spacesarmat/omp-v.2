---
type: component
status: proposed
tags: [core]
---

# Core Overview

Кандидаты на фундаментальную инфраструктуру:
- Rust Core (`core/rust/`, ADR-025) — serde-контракт `TorrentEngine` и
  FFI-приложение для мобильных клиентов; см. `Rust Core.md`;
- module contracts и registry;
- Module Manager и lifecycle;
- Event Bus;
- dependency injection / composition;
- permissions/capabilities;
- logging/diagnostics;
- configuration interfaces;
- error isolation primitives.

Не помещать в Core бизнес-логику каталога, tracker providers, конкретные реализации плееров и UI отдельных функций.

Добавлять компонент в Core только если он фундаментален, используется несколькими модулями и не принадлежит конкретной предметной области.
