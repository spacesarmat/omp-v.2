---
type: module
id: ENGINE-MANAGER
status: active
version: 0.1.0
owner:
platforms: [android, ios]
tags: [module, core, engine-manager, tor005, events]
---

# Engine Manager (`core/engine-manager/`)

## Purpose

Слой TOR-005: регистрация движков, выбор/fallback по политике, health и
событийный мост (polling → `EventEnvelope`). Решение (b) ADR-027 (approved):
Engine Manager размещён в TS-слое — чистый TS без RN/Node/DOM (ADR-011 D5);
Rust получает чистый librqbit-адаптер без manager-логики. Реализация: задачи
10-12 плана `docs/superpowers/plans/2026-12-12-rust-local-adapter-plan.md`
(дизайн §3.2-§3.3, `docs/superpowers/specs/2026-12-11-rust-local-adapter-design.md`,
approved владельцем 2026-12-12).

## Scope

Пакет `@omp/engine-manager` (`core/engine-manager/`, private, ESM, 0.1.0):

- `src/types.ts` — re-export контрактных типов (`EngineManagerConfig`,
  `EngineFallbackPolicy`, `EngineHealth`, `EngineError`, `EngineCapabilities`,
  `EngineKind`, ...); `EngineConfigTs` (зеркало FFI `EngineConfig`:
  dataDir/downloadsDir); интерфейс `TorrentEngineAdapter` (async:
  capabilities/health/initialize/start/stop/addTorrent/listTorrents/
  getTorrentStatus/getEngineStatus/dispose); `isValidEngineId` (зеркало Rust
  `is_engine_id`, паттерн `^[a-z0-9]+(-[a-z0-9]+)*$`); `deriveHealth`
  (R21: ready → healthy; initializing → degraded; stopped/error →
  unavailable; `message` — pass-through `status.message` во всех состояниях);
- `src/engine-manager.ts` — `EngineManager`: реестр adapters, health-cache и
  указатель активного движка; `select()`/fallback по политике;
  `EngineManagerError` (R26: `select()`/`health()` reject'ятся ТОЛЬКО этим
  классом; shape контрактного `EngineError` `{ code, retryable, message }`);
  конфиг валидируется `validateEngineManagerConfig` (R25: невалидный конфиг —
  программная ошибка, plain Error);
- `src/event-bridge.ts` — `createEventBridge(deps)`: polling → diff →
  контрактные `EngineEvent` в envelope-конвенции D4; `{ start, stop,
  pollOnce }`;
- `src/index.ts` — публичный API пакета.

## Non-Goals

- собственных сетевых/дисковых операций: все torrent-операции идут через
  `TorrentEngineAdapter` (FFI/RN-сторона);
- создания/wiring движков: composition root платформы (задача 14,
  `apps/mobile/src/app/`);
- логики TorrServer/cloud: `network-torrserver` — отдельный адаптер
  (companion-направление, ADR-024);
- точной доставки событий через FFI: `drain_events()` отложен до появления
  потребителя (D2, вариант B).

## Public Contracts

- контракты `contracts/torrent-engine` — единственный источник типов
  (codegen): конфиг валидируется контрактным валидатором
  `validateEngineManagerConfig`; payload событий — `validateEngineEvent`
  ДО упаковки в envelope;
- ошибки нормализуются в контрактный `EngineError` (единый словарь кодов —
  `EngineErrorCode`, shared с `@omp/diagnostics` `OmpError.code`);
- envelope D4 (дизайн §3.3):
  `{ type: torrent.engine.${event.type}, schemaVersion: 1, source: org.omp.${engineId}, timestamp: ISO, id: uuid, payload }`;
  валидацию envelope НЕ дублируем — `EventBus.publish` валидирует сам
  (дизайн, строка 226).

## TOR-005: выбор и fallback

- конфиг: `preferredEngine` / `fallbackEngine` (`network-torrserver` |
  `rust-local`) / `fallbackPolicy`;
- политики (контрактный enum `EngineFallbackPolicy`): `prefer-network`,
  `prefer-local`, `network-only`, `local-only`;
- матрица выбора: политика × health-состояния (`healthy`/`degraded`/
  `unavailable` из `deriveHealth`; EngineStatus.state — источник истины для
  health, дизайн строки 191-192);
- kind-матч: политика не проверяет kind preferred-движка (R24) — например,
  `prefer-network` с `preferredEngine: 'rust-local'` при healthy primary
  возвращает `rust-local` (запинено тестом);
- отказ probe-движка фиксируется в диагностиках (`OmpError` с
  `{policy, preferredEngine, fallbackEngine, reason}`), fallback-выбор
  продолжается.

## Событийный мост (`createEventBridge`)

- polling: `adapter.listTorrents()` + `adapter.getEngineStatus()`; интервал
  по умолчанию 1500 ms (настраиваемый `intervalMs`; дизайн §3.3 вариант A —
  TS-деривация, ~1-2 s);
- правила diff — ручной mirror Rust `derive_events`
  (`core/rust/crates/omp-engine/src/librqbit/events.rs`): added (hash есть в
  curr, нет в prev) / completed (progress ≥ 1.0 из финального состояния, а не
  из перехода) / progress (рост без завершения); removal-событий нет;
  порядок: все added, затем progress/completed в порядке curr;
- `EngineStopped` — на переходе ready→stopped, один раз на переход, после
  diff-событий (в `deriveEvents` не входит);
- надёжность (R31/R33): первый успешный poll establishes baseline и НЕ эмитит
  torrent-события (без added-flood существующих torrent); `pollOnce` не
  reject'ится никогда (rejection адаптера и contract-violating resolve
  ловятся → диагностика); неудачный poll не двигает baseline; baseline
  двигается после успешного poll независимо от исходов publish;
  `start()`/`stop()` идемпотентны (без stack-интервалов; stop-before-start —
  no-op);
- диагностика (R30): `OmpError` (словарь `EngineErrorCode`: `invalid_input`
  для невалидного payload, `unknown` для poll/adapter/publish-отказов);
  errorRecorder FIRST, затем logger; невалидный payload не публикуется;
  сбой publish одного события не прерывает остальные.

## Dependencies

Только workspace (4): `@omp/diagnostics` (Logger/ErrorRecorder/OmpError),
`@omp/event-bus` (EventBus), `@omp/event-contracts` (типы envelope),
`@omp/torrent-engine-contracts` (типы + валидаторы).

Заметка (carry задачи 10): дизайн §3.2 перечисляет 3 зависимости; четвёртая
(`@omp/event-contracts`) добавлена для событийного моста задачи 12. Дизайн —
approved-документ; выравнивание — только в owner-батче вместе с утверждением
ADR-027.

## Events

публикует в `EventBus` envelope'ы: `torrent.engine.torrent-added`,
`torrent.engine.torrent-progress`, `torrent.engine.torrent-completed`,
`torrent.engine.engine-stopped` (payload — контрактный `EngineEvent`,
валидированный до упаковки).

## Permissions / Capabilities

нет: чистый TS, без сети/диска/разрешений; capabilities предоставляет
`TorrentEngineAdapter.capabilities()` (контрактный `EngineCapabilities`).

## Platform Support

платформенно-агонстичен (без RN/Node/DOM — ADR-011 D5): тестируется vitest
без устройства; первый потребитель — mobile composition root (задача 14);
переиспользование TV/desktop-треками — возможно по конструкции (ADR-027).

## Data and Migrations

персистентности нет: health-cache и указатель активного движка — в памяти
процесса; конфиг передаёт composition root; миграций нет.

## Security

(дизайн §4; критерий выхода задачи 13)

- нет HTTP API (D5) → нет loopback/auth-поверхности (пакет не открывает
  портов и не принимает внешних вызовов);
- секретов в Фазе 5 нет;
- лимиты соединений — константы Rust-адаптера (фиксируются задачей 15);
- u64 → JS: потеря точности > 2^53 — TurboModule spec использует `string`
  для u64-полей (задача 14, дизайн, строка 234); мост получает rates/sizes
  уже строками от FFI-адаптера;
- ENC-3B: platform-verifier init до первого HTTPS-трекера — ответственность
  платформы (Kotlin-bootstrap), этап 2 device smoke (задача 15); сам мост
  сетевых вызовов не выполняет — только polling адаптера.

## Testing

vitest (`pnpm --filter @omp/engine-manager test`): `types.test.ts`
(deriveHealth: все 4 состояния × null/non-null message; isValidEngineId),
`engine-manager.test.ts` (матрица TOR-005: политики × health; R24 kind-матч;
R25/R26), `event-bridge.test.ts` (правила diff; формат envelope;
невалидный payload не публикуется; ошибка poll не роняет мост; `stop()`
прекращает поллинг). CI — существующий джоб `test` (install → lint → build →
test).

## Compatibility and Versioning

- пакет 0.1.0, private, ESM (`type: module`), exports через `dist/`;
- типы — codegen из `contracts/torrent-engine`; дрейф ловят
  кросс-языковые fixture-тесты Фазы 1;
- `TorrentEngineAdapter` — stable-интерфейс для FFI-адаптера задачи 14.

## Acceptance Criteria

- [x] выбор/fallback по политикам TOR-005 (задача 11);
- [x] событийный мост polling → envelope (задача 12);
- [x] валидация конфига/payload контрактными валидаторами;
- [x] docs: ADR-027 + Module-док (задача 13);
- [x] wiring в composition root (задача 14);
- [x] device smoke S21 (задача 15) — S21 Ultra, Android 15, 2026-12-13.

## Related ADRs

- ADR-027 Engine Manager Placement (approved) — решение (b): manager в TS;
- ADR-025 Rust Core Stack (approved) — sync-first FFI (решение 6);
- ADR-026 Mobile FFI Contour (approved) — FFI-поверхность не меняется;
- ADR-011 D5 — чистый TS (без RN/Node/DOM) в core-пакетах;
- ADR-024 Mobile Engine Strategy (proposed) — companion/network-torrserver.

## Related Documents

- `docs/superpowers/specs/2026-12-11-rust-local-adapter-design.md` — дизайн
  §3.2-§3.3 (approved 2026-12-12);
- `docs/superpowers/plans/2026-12-12-rust-local-adapter-plan.md` — задачи
  10-12;
- `core/engine-manager/README.md` — README пакета;
- [[03-Core/Librqbit Adapter|Librqbit Adapter]] — Rust-адаптер (manual mirror
  `derive_events`);
- [[03-Core/Rust Core|Rust Core]] — FFI-поверхность (`RustEngine`).

## Open Questions

- ~~дизайн §3.2: число зависимостей 3 vs 4 (carry задачи 10)~~ — решено
  2026-12-13 (owner-батч: +`@omp/event-contracts`);
- `drain_events()` (D2, вариант B) — при появлении потребителя точных
  переходов событий;
- ~~утверждение ADR-027 владельцем~~ — решено 2026-12-13 (`approved` +
  запись в Decision Log, owner-батч).