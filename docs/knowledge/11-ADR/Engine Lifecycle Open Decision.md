---
type: architecture-question
status: open
date: 2026-12-14
tags: [adr, engine-lifecycle, ffi, rust, mobile]
---

# Engine Lifecycle — Open Decision

Два отложенных архитектурных вопроса, объединённых тем, что оба касаются жизненного
цикла torrent-движка на шве Kotlin↔Rust (FFI-контур ADR-026): инициализация на
bootstrap и teardown при инвалидации модуля. Требуется дизайн-обсуждение владельца
и ADR (один или два связанных — вопрос к обсуждению). До решения текущее поведение
считается утверждённым «как есть» (approved-as-is) и кодом не меняется.

По образцу `06-Backend/Shared Infrastructure Open Decision.md`: после фиксации
решения в ADR документ переводится в `decided`, а в [[11-ADR/Decision Log|Decision Log]]
вносится запись.

## Вопрос 1 — ENC-3B: инициализация rustls-platform-verifier (Android)

**Контекст.** reqwest 0.13 (feature `rust-tls` → rustls) на Android тянет
rustls-platform-verifier, который паникует без JVM-инициализации: любой
HTTPS-трекер-анонс в чистом native-бинарнике роняет воркер (spike Фазы 3, ENC-3B;
дизайн `docs/superpowers/specs/2026-12-11-rust-local-adapter-design.md`, §2 п. 4,
§3.1, §8). Требование дизайна: FFI-слой обязан инициализировать platform-verifier
из Kotlin до первого HTTPS-вызова (bootstrap TurboModule, §3.4 шаг 5).

**Текущее состояние.** Device-smoke использует DHT-only магнит (HTTPS не
затрагивается) — митигция, не устраняющая причину. Инициализация verifier отложена
(решение владельца 2026-12-14, тред CodeRabbit PR #28 № 3): дизайн требует
инициализации из Kotlin до первого HTTPS, но FFI-поверхность `RustEngine`
Android-контекст (Context) не несёт, а поверхность FFI не должна меняться при
смене backend (design spec, `docs/superpowers/specs/2026-12-11-rust-local-adapter-design.md:41-42`,
цитирует док-строки трейта `EngineBackend`) — нужен отдельный дизайн-ход.

**Вопросы к обсуждению.**
- Механизм инициализации: (а) расширение FFI-поверхности (новый метод/параметр с
  Context — допустимо ли это при правиле о неизменности поверхности?); (б)
  глобальная инициализация из Kotlin-bootstrap до создания движка (без изменения
  поверхности); (в) альтернативная конфигурация rustls/verifier без Context?
- Точка инициализации: bootstrap TurboModule (`OmpTorrentEngineModule`) vs
  composition root (`apps/mobile/src/app/`)?
- iOS (Фаза 6): свой контур верификации — единое решение или платформенно-специфичное?
- Верификация: device-smoke этап 2 с реальными HTTPS-трекерами либо явный DHT-only
  прогон (зафиксировать в отчёте задачи 15).

**Связано:** ADR-026 (Mobile FFI Contour); spike-отчёт Фазы 3 (ENC-3B);
[[03-Core/Librqbit Adapter|Librqbit Adapter]] (Open Questions); device-smoke (DHT-only).

## Вопрос 2 — Teardown latency: drain in-flight adds при `invalidate()` / `stop()`

**Контекст.** `invalidate()` TurboModule (JS reload) вызывает best-effort `stop()`,
который синхронно дренирует in-flight `add_torrent` до нуля
(`drain_in_flight_adds`, `engine.rs:476-497`), прежде чем остановить сессию.
`session.add_torrent` ограничен `METADATA_TIMEOUT = 180 s` (`engine.rs:73`;
зафиксировано device-замером задачи 15: cold DHT bootstrap ~2 мин), но таймаут не
покрывает чтение локального torrent-файла (`std::fs::read`, `engine.rs:646-652`) —
оно происходит до старта таймаута, поэтому медленное чтение способно растянуть
`stop()` дольше 180 s. Дрейн намеренный: незавершённый add против
СТАРОЙ сессии мог бы сбросить persistence-снапшот поверх `session.json` новой сессии
после рестарта (`engine.rs:406-409`). После дрейна `stop()` инкрементит `generation`
(`engine.rs:432`), отсекая adds старого поколения.

**Текущее состояние.** CodeRabbit (PR #32, Trivial · reliability): синхронный `stop()`
в `invalidate()` может заблокировать поток RN-инвалидации на ~`METADATA_TIMEOUT` или
дольше (таймаут покрывает только `session.add_torrent`; чтение локального файла до
него не ограничено).
Решение владельца 2026-12-14 (option A): без изменения кода в этом батче; отложено
в отдельное дизайн-обсуждение (этот документ). Дрейн остаётся намеренным/approved.

**Вопросы к обсуждению.**
- Синхронный drain (current: correctness > latency) vs асинхронный (invalidate не
  блокируется, drain в фоне) vs ограниченный таймаут drain'а?
- Гарантии: целостность `session.json`; отсутствие второго runtime до завершения
  первого — гарантия, которую нужно зафиксировать в ADR, а не текущий guard
  `engineCreated` (поле инстанса одного TurboModule: не даёт его собственному
  `invalidate()` пересоздать lazy engine, но не мешает другому инстансу создать
  свой engine); поведение при JS reload во время активного download.
- Взаимосвязь с Вопросом 1: и bootstrap-инициализация, и teardown — части единого
  lifecycle-контракта движка (init → ready → stop/drain → close); возможно, один ADR
  на lifecycle целиком.

**Связано:** ADR-026; ADR-027 (Engine Manager Placement); `engine.rs`
(stop/drain/generation); review PR #32; [[03-Core/Librqbit Adapter|Librqbit Adapter]]
(Lifecycle).

## Статус и следующие шаги

Открыто. Ожидает дизайн-обсуждения владельца. По итогам: ADR (один или два) →
[[11-ADR/Decision Log|Decision Log]] → перевод этого документа в `decided`. До того
текущее поведение (DHT-only smoke; синхронный drain при invalidate) действует как есть
и не меняется.