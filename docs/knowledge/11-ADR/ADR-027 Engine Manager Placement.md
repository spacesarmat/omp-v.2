---
type: adr
id: ADR-027
status: approved
date: 2026-12-13
decision_owner: spacesarmat (repository owner)
tags: [adr, engine-manager, placement, rust, typescript, tor005, events]
---

# ADR-027: Engine Manager Placement — manager в TS-слое, Rust — чистый librqbit-адаптер

## Status

Approved 2026-12-13 (владелец, чат: «1 целиком»). Черновик подготовлен 2026-12-13 (задача 13 плана
`docs/superpowers/plans/2026-12-12-rust-local-adapter-plan.md`) по решению
владельца — **вариант (b): Engine Manager в TypeScript-слое**, Rust получает
чистый librqbit-адаптер (зафиксировано в преамбуле дизайна
`docs/superpowers/specs/2026-12-11-rust-local-adapter-design.md`, решение
владельца 2026-12-11; дизайн approved владельцем 2026-12-12; D6 — подтверждение
подхода). Основание: гибридный аудит
`docs/architecture/hybrid-torrent-engine-audit.md` (§5.2, §6 пункт 3);
ADR-025/ADR-026
(approved). Запись в Decision Log добавлена 2026-12-13 после утверждения владельцем (owner-батч, тот же день).

## Context

- Фаза 5 мастер-плана (rust-local адаптер) добавляет второй движок контракта
  `TorrentEngine` (librqbit 9.1.0, резервная ветка D-B) и слой Engine Manager:
  регистрация движков, capabilities, выбор, fallback-политика TOR-005, health,
  события. Гибрид-аудит (§3, строка 109) определяет Torrent Engine Manager /
  Registry / Selector как «Новый слой»: «выбор движка до добавления
  vs ошибка после добавления (правила §5 предложения) — в репозитории не
  проектировались» — размещения manager-логики предшествовавшее решение не
  проектировало.
- Manager-модели (`EngineManagerConfig`, `EngineFallbackPolicy`, `EngineHealth`,
  `EngineError`, `EngineCapabilities`, `EngineKind`) уже заложены в контракте
  `contracts/torrent-engine` (Фаза 1, PR #22) именно под реализацию: README
  контракта фиксирует «Реализация выбора/fallback — этапы 3–4» (дизайн §3.2).
- Rust-контур определён ADR-025 (решение 1): `omp-engine` — типы контракта +
  адаптер librqbit; FFI sync-first (ADR-026 решение 2). Manager-политика в Rust
  потребовала бы расширения FFI-поверхности без текущего потребителя (R-2).
- Решение владельца: «Фаза 5 вариант Б» — Engine Manager в TS-слое, Rust —
  чистый librqbit-адаптер без manager-логики (дизайн, преамбула; разрешение на
  Фазу 5 дано владельцем по Global Constraints мастер-плана).

## Decision

1. **Engine Manager — в TS-слое**: пакет `core/engine-manager`
   (`@omp/engine-manager`): чистый TS без RN/Node/DOM (ADR-011 D5), зависимости
   только workspace. Владеет политикой выбора/fallback TOR-005, health-cache и
   событийным мостом (polling → `EventEnvelope`, конвенция D4 дизайна §3.3).
2. **Rust — чистый librqbit-адаптер**: модуль `librqbit` в `crates/omp-engine`
   (дословно ADR-025 решение 1) + тонкая обёртка `LibrqbitBackend` в
   `crates/omp-ffi` (дизайн D1, вариант A); cargo-feature `librqbit` по
   умолчанию OFF (митигция R-4: джоб `rust` librqbit не тянет; Android-сборка
   `.so` включается флагом). Выбор/fallback-логика в Rust НЕ размещается.
3. **FFI-поверхность не расширяется**: доставка событий — TS-деривация через
   polling (дизайн D2, вариант A; R-2 sync-first). Новый FFI-метод
   `drain_events()` — отложен до появления реального потребителя точных
   переходов.
4. **Контракты — единственный источник типов**: TS-модели менеджера — codegen из
   `contracts/torrent-engine`; конфиг валидируется контрактным валидатором
   (`validateEngineManagerConfig`); ошибки адаптеров нормализуются в
   контрактный `EngineError`.

## Альтернативы (рассмотрены и отвергнуты)

- **A. Размещение manager в `apps/mobile/src/platform/`** (дизайн D3, вариант B) —
  меньше пакетов, но логика выбора/fallback становится нетестируемой вне
  RN-контекста и неповторно используемой TV/desktop-треками. Отвергнуто: выбран
  вариант A дизайна (`core/engine-manager` — чистый TS, тестируется vitest в
  существующем CI-джобе `test`, переиспользуем).
- **B. Доставка событий через новый FFI-метод `drain_events()`** (дизайн D2,
  вариант B) — точные переходы вместо polling, но расширение FFI-поверхности
  (перегенерация bindings) и Rust-сторона событий без реального потребителя
  (R-2). Откладывается до появления потребителя.
- **C. Manager в Rust (FFI-first)** — противоречит формулировке ADR-025 решение 1
  («omp-engine — типы контракта + адаптер librqbit») и решению владельца
  (вариант (b)); manager-модели заложены в TS-контракте Фазы 1 именно под
  реализацию; sync-first FFI не требует от Rust политики выбора. Отвергнуто.

## Consequences

**Положительно:**
- TS-слой владеет политикой выбора: матрица TOR-005 (4 политики × health-
  состояния) тестируется vitest без RN/устройства; логика переиспользуется
  TV/desktop-треками;
- контракты — единственный источник типов (codegen); дрейф manager-моделей ловят
  кросс-языковые fixture-тесты Фазы 1;
- Rust-адаптер остаётся тонким (EngineBackend-паритет с `StubEngine`), FFI-
  поверхность не изменилась (правило дизайна: неизменность при смене backend);
- CI: новая джоба `rust-librqbit` (clippy/test с feature-on + offline-шаг для
  parity-тестов) покрывает librqbit-сборки; джоба `rust` (feature off) не
  меняется — CI не ослаблен.

**Отрицательно / риски:**
- две реализации правил деривации событий (Rust `derive_events` ↔ TS
  event-bridge) — ручной sync; митигция: перекрёстные комментарии в обоих файлах
  и паритетные тесты на обеих сторонах;
- polling-доставка грубее переходов (дизайн D2): `torrent-completed` выводится
  из финального состояния, а не из перехода — компромисс принят (R-2);
- ADR-027 утверждён владельцем 2026-12-13: Decision Log пополнен (тот же
  owner-батч); мастер-план Фазы 5 правится только по завершении Фазы 5
  (owner-gate; чекбоксы — через byte-протокол).

## Открытые вопросы

- ~~Утверждение ADR-027 владельцем~~ — решено 2026-12-13: `approved` +
  запись в Decision Log (owner-батч).
- ~~Дизайн §3.2: список зависимостей пакета (3 в дизайне против 4 в плане)~~ —
  решено 2026-12-13: +`@omp/event-contracts` (owner-батч, byte-протокол).

## Связанные документы

- `docs/superpowers/specs/2026-12-11-rust-local-adapter-design.md` (approved
  2026-12-12) — преамбула (вариант (b)), D1-D7, §3.2-§3.3, §4 (security).
- `docs/superpowers/plans/2026-12-12-rust-local-adapter-plan.md` — задачи 1-15.
- ADR-025 (Rust Core Stack, approved) — решение 1: `omp-engine` = типы контракта
  + librqbit-адаптер; решение 6: sync-first.
- ADR-026 (Mobile FFI Contour, approved) — sync-first FFI (решение 2); неизменность
  FFI-поверхности при смене бэкенда — требование дизайна (спека
  `2026-12-11-rust-local-adapter-design.md:41-42` цитирует док-строки трейта
  `EngineBackend`), не текст ADR-026.
- ADR-024 (Mobile Engine Strategy, proposed) — rust-движок как резерв D-B;
  решением (b) не затронут.
- `contracts/torrent-engine/` (manager-модели TOR-005), `contracts/events/`
  (event envelope), `core/event-bus/`, `core/engine-manager/`.
- Module-доки: [[03-Core/Librqbit Adapter|librqbit-адаптер]],
  [[03-Core/Engine Manager|engine-manager]].