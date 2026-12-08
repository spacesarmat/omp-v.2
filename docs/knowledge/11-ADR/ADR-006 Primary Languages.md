---
type: adr
id: ADR-006
status: approved
date: 2026-12-08
decision_owner: spacesarmat (repository owner)
tags: [adr, localization, client]
---

# ADR-006: Russian and English as Primary Languages

## Status
Approved. Файл создан как восстановленная запись решения (первоначальный файл и детальный i18n-документ утрачены при пересоздании проекта); формулировка — из `11-ADR/Decision Log.md`.

## Decision
Русский и английский — основные языки интерфейса. Английский — fallback для любого untranslated контента.

## Notes
Детальный источник (i18n-спецификация старого проекта) утрачен. При implementation модуля Localization (Phase 2) спецификацию языков и fallback-цепочки следует пересоздать и приложить к этому ADR как Amendment.

## Related Documents
- `04-Modules/Module Catalog.md` (Localization module, status: proposed)
- `10-UX/UI Principles.md`
