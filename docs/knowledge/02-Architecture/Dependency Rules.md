---
type: architecture-standard
status: proposed
tags: [architecture, dependencies]
---

# Dependency Rules

- UI зависит от application contracts, но не определяет доменную модель.
- Domain не зависит от UI, SDK платформ или сетевых клиентов.
- Modules используют только публичные contracts.
- Platform adapters реализуют интерфейсы общих слоёв.
- Composition root связывает реализации.

Один владелец каждого публичного contract. Не использовать `shared` как свалку. Не экспортировать внутренние типы без причины. Архитектурные проверки должны выявлять циклы и запрещённые импорты.
