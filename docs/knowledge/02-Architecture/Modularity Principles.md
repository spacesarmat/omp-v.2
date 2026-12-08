---
type: architecture-standard
status: proposed
tags: [architecture, modules]
---

# Modularity Principles

OMP — расширяемая модульная платформа. Новые крупные функции по умолчанию являются самостоятельными модулями; Core содержит только фундаментальную инфраструктуру.

## Каждый модуль имеет
- публичный API/contract;
- назначение и границы ответственности;
- независимые тесты и документацию;
- зависимости и совместимость;
- версию и migration/deprecation policy;
- permissions/capabilities;
- список поддерживаемых платформ.

## Запрещено
- циклические зависимости;
- импорт внутренних файлов соседних модулей;
- прямое изменение состояния другого модуля в обход API;
- неявные глобальные зависимости;
- передача секретов через клиентские contracts.

## Взаимодействие
Публичные интерфейсы, события через контролируемый Event Bus, dependency injection и versioned contracts. Event Bus не заменяет синхронный API.

## Уровни расширений
1. Core Modules — официальные системные.
2. Official Extensions — официальные расширения.
3. Community Plugins — сторонние плагины с усиленной проверкой.

TypeScript API не является sandbox. Недоверенный код требует реальной изоляции.

## Module Manager
Discovery, registration, lifecycle, dependency resolution, compatibility, enable/disable, permissions, diagnostics и fault isolation.

## Ограничения платформ
Динамическая установка кода может быть запрещена магазинами/ОС. Предусмотреть встроенные отключаемые модули, build-time modules, remote/server modules, data-only extensions, themes/locales. Динамические плагины — только где это разрешено и безопасно.

## CI
Проверка forbidden imports, циклов, exports, contract compatibility и модульных тестов.
