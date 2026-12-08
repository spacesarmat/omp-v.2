---
type: adr
id: ADR-008
status: approved
date: 2026-12-08
decision_owner: spacesarmat (repository owner)
tags: [adr, plugins, security]
---

# ADR-008: Plugin Policy and Dynamic Extensions

## Status
Approved. Закрывает открытые вопросы «Plugin sandbox/signing» и частично «Точная политика динамических расширений на каждой платформе» из Decision Log.

## Context
Каталог `plugins/` запланирован как точка расширения. Сторонний исполняемый код требует подписи, permissions и реальной изоляции (`08-Security/Security Principles.md`). Платформенное ограничение: TV (Tizen 4+, webOS 4+) как Web App не исполняет произвольный сторонний код — там возможны только декларативные расширения (манифесты, данные). Реализация sandbox — значительный объём работы.

## Decision Drivers
- Отсутствие реальной сторонней экосистемы на старте.
- Платформенные ограничения TV: динамический код невозможен в принципе.
- Стоимость достройки sandbox задним числом, если contracts не заложены сразу.

## Considered Options
- **1 — Отложить sandbox**: сейчас только официальные модули (встроенные в сборку); contracts (manifest, permissions, signature) проектируются сразу.
- **2 — Signed plugins сразу**: подпись + permissions + изолированная среда (WASM/worker/iframe) с начала.
- **3 — Открытая платформа**: сторонний код на всех платформах.

## Decision
Вариант **1**, эволюция к варианту 2 при появлении реальной экосистемы:
- Сейчас исполжается **только официально опубликованный код**, входящий в сборку платформенного хоста.
- В Phase 1 (Core) contracts модулей/плагинов фиксируют **формат** manifest, permissions и подписи (см. `examples/module-manifest.example.json`), чтобы подключение сторонних плагинов позже было вопросом trust/packaging, а не переработкой архитектуры.
- **TV (Tizen/webOS): только декларативные расширения** (манифесты и данные), динамический код — никогда, как платформенное ограничение.
- Сторонние исполняемые расширения разрешаются только после: подписи, permissions-модели, изолированной среды и мобильной/десктопной проверки изоляции.

## Consequences
- Нет риска исполняемого стороннего кода на старте.
- Экосистема плагинов откладывается осознанно.
- Contracts Phase 1 обязаны закладывать signing/permissions — иначе вернёмся к переработке.

## Security and Platform Impact
- До выполнения условий (подпись + permissions + изоляция) запуск стороннего кода запрещён на всех платформах.
- Официальные модули подчиняются тем же permissions-контрактам, что и будущие сторонние — единая модель с самого начала.

## Implementation / Migration
- Phase 1: contracts manifest/permissions/signature (формат, без исполняемого sandbox).
- Отдельный ADR — при первом реальном запросе на сторонний плагин: выбор среды изоляции (WASM/worker/iframe) и платформенная матрица.

## Related Documents
- `04-Modules/Module Catalog.md`
- `08-Security/Security Principles.md`
- `examples/module-manifest.example.json`
- ADR-002 (Modular Platform)
