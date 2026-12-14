# План: внутренний Rust-движок (D-B / librqbit) — второй адаптер `TorrentEngine`

**Дата:** 2026-12-11
**Статус:** proposed (план не исполнен; каждое здание — только после явного разрешения владельца)
**Основание:** решение владельца D-B (2026-12-11, гибридный аудит §1); follow-on секция
Плана companion-интеграции (PR #20, в main `9fc8a75`); Rust-аудит (proposed) — фазы R0/R1;
гибридный аудит §5.2/§6/§7; ADR-024 (proposed, в main).

**Goal:** внутренний Rust-движок на librqbit как **второй адаптер** контракта `TorrentEngine`
(резервная ветка D-B): мобильный торрент-стек без GPL-гейта TorrServer (Apache-2.0),
contract-first, Android-first, с обязательным spike-гейтом мобильной зрелости librqbit.

**Architecture:** `contracts/torrent-engine` (Schema-first, ADR-011 D2) → `core/rust/`
(cargo workspace, движок + адаптер librqbit) → UniFFI bindings (generated) →
**hand-written TurboModule-обёртка** (generated bindings ≠ TurboModules, Rust-аудит R-1) →
RN. TV/desktop не затрагиваются. Engine Manager проектируется на уровне контрактов сразу
(гибридный аудит §6.3), реализация rust-local — в этой ветке.

---

## Проверенные факты (2026-12-11, web + репозиторий)

1. **librqbit 9.1.0** (crates.io, 2026-10-29), **Apache-2.0** (все 29 версий), edition 2024
   (→ Rust ≥ ~1.85); репозиторий **`ikatson/rqbit`** (ссылка `idanovich/librqbit` из ТЗ — 404).
   Функции: magnet/`.torrent`, собственный DHT (BEP-5/32), PEX, uTP, **sequential download —
   default and only option**, HTTP API (`/stream` с Range), fastresume/`SessionPersistenceConfig`,
   rate limiting, Basic auth, mDNS, `Api`-фасад с сериализуемыми типами.
2. **Мобильная зрелость librqbit НЕ подтверждена** (нет Android/iOS артефактов/биндингов upstream)
   — главный риск трека; гейт — spike на реальном устройстве (Фаза 3).
3. Кросс-компиляция Android: TLS — feature `rust-tls` (rustls, без OpenSSL); sha1 — `sha1w`
   (`sha1-ring` в паре с rust-tls). Гибридный аудит §5.2.
4. **Rust-кода в репозитории ноль** (0 `Cargo.toml`/`*.rs`/`rust-toolchain`); в CI (`ci.yml`,
   2 job) Rust-джобы нет. `core` уже в `ALLOWED_TOP_DIRS` (architecture-checks) — `core/rust/`
   не требует правки allowlist.
5. **UniFFI 0.33.0** (MPL-2.0); generated bindings — не TurboModules; async — только sync-first
   FFI в R1 (Rust-аудит R-1/R-2). Лицензии UniFFI/tokio/serde совместимы с проприетарной
   поставкой как библиотеки (финальное слово — юридический трек).
6. TOR-005 (fallback на локальный движок) и TOR-016 (cross-platform контракт Rust Engine) —
   резервная ветка D-B; в companion-план не входят (гибридный аудит §6.7).

## Global Constraints

- **Контракт-first:** `TorrentEngine` в `contracts/` — JSON Schema как единый source of truth
  (ajv TS + serde Rust, R-3: кросс-языковые тесты на одном fixture-наборе).
- **Каждая фаза — только после явного разрешения владельца**; ADR-проекты P-1/P-2 — до кода.
- **Spike-гейт Фазы 3:** librqbit не принимается в продукт, пока не доказан на устройстве S21
  (add/download/sequential-stream/fastresume). Провал spike → остановка ветки, возвращение к
  network-режиму (ADR-015/024); libtorrent — не рассматривается (заглушка, §5.3).
- **Sync-first FFI:** асинхронность — только при реальном потребителе (R-2); callback из Rust
  без `AttachCurrentThread` = crash — зафиксировать в R1-доке.
- **GPL-трек не затрагивается:** Apache-2.0 librqbit не влечёт GPL-обязательств; юрзаключение
  TorrServer (ADR-015 D3) — отдельный трек, этот план от него не зависит.
- Не менять утверждённые ADR без подтверждения владельца; новые решения — ADR (proposed) +
  Decision Log после утверждения (проверка 4 architecture-checks).
- UTF-8, без перекодировок; commit/push/merge — только с явного разрешения.

---

## Фаза 0 — ADR-проекты и решения владельца

- [x] **P-1 → ADR-025 «Rust Core Stack» (proposed):** черновик создан 2026-12-11
      (`docs/knowledge/11-ADR/ADR-025 Rust Core Stack.md`): placement `core/rust/`,
      toolchain pin stable 1.100.1, edition 2024, CI-джоб `rust` (fmt/clippy/test + кэш
      `target/`, блокирующий, исключения линтов только через `#[allow]`), лицензионная
      позиция (UniFFI MPL-2.0, librqbit Apache-2.0).
- [x] **P-2 → ADR-026 «Mobile FFI-контур» (proposed):** черновик создан 2026-12-11
      (`docs/knowledge/11-ADR/ADR-026 Mobile FFI Contour.md`): hand-written TurboModule-обёртка
      над UniFFI proc-macros; sync-first FFI; JNI-ловушки (AttachCurrentThread, типы);
      Android JNA ≥ 5.12.0, kotlinx-coroutines ≥ 1.6.4 (добавление только в Фазе 4);
      iOS staticlib — отдельно (R-6).
- [x] Решение владельца (2026-12-11, приняты defaults): Q-2 = `core/rust/`;
      Q-3 = pin stable 1.100.1; UDL = proc-macros.
- [ ] Утверждение владельцем ADR-025/ADR-026 (status proposed → approved).
- [ ] После утверждения: Decision Log entries (owner action; проверка 4).

**Критерии выхода:** P-1/P-2 приняты владельцем (status → approved), Q-2/Q-3 решены.

## Фаза 1 — Контракт `TorrentEngine` (contracts/)

- [ ] Модели (гибридный аудит §6.1): `TorrentInput`, `TorrentId`, `EngineId`,
      `EngineCapabilities`, `EngineHealth`, `TorrentInfo`, `TorrentFile`, `MediaStream`, опции;
      унифицированные статусы задач.
- [ ] Методы: add (magnet/`.torrent`/file), remove, pause/resume, list/stats, stream-дескриптор,
      события (через существующий `contracts/events`, envelope-схема).
- [ ] **Engine Manager на уровне контрактов** (иначе контракт придётся ломать, §6.3): выбор
      движка (network TorrServer / rust-local), capabilities-матрица, fallback-политика (TOR-005).
- [ ] JSON Schema — единый source of truth; генерация TS-типов из схемы;
      fixture-набор + ajv contract-тесты в CI (TS-сторона, существующий CI-джоб).
- [ ] Версионирование контракта, владелец, ошибки, гарантии синхронности (правила `contracts/README.md`).
- [ ] Совместимость: additive-only для source-модели (`engine`-поле, ADR-019); sync/device-local
      границы состояния задач (ADR-017) — зафиксировать в контракте.

**Критерии выхода:** контракт опубликован в `contracts/torrent-engine`; ajv contract-тесты
зелёные в CI (TS-сторона); CodeRabbit-гейты закрыты. Rust-сторона contract-тестов (serde)
подключается в CI в Фазе 2 (workspace + джоб `rust`) — см. критерии выхода Фазы 2.

## Фаза 2 — R0: toolchain & CI spike

- [ ] `rust-toolchain.toml` (pin из P-1); `core/rust/` cargo workspace с hello-world крейтом.
- [ ] CI-джоб `rust`: fmt/clippy/test + кэш `target/` (SKIP_DIRS уже учитывает); время джобы
      зафиксировано в отчёте (R-4).
- [ ] Генерация serde-структур из схемы (модели Фазы 1); `cargo test` подключён к прогону
      contract-тестов Фазы 1 (serde-часть).
- [ ] Документ-итог R0 (toolchain, edition, MSRV, лицензионная позиция) — сверен с P-1.

**Критерии выхода:** зелёный CI с Rust-джобом на PR; локальная сборка workspace reproducible;
кросс-языковые contract-тесты зелёные в CI (ajv + cargo test на общем fixture-наборе).

## Фаза 3 — Spike librqbit на Android (S21) — ГЕЙТ ВЕТКИ

- [x] Кросс-сборка: `aarch64-linux-android`, `rust-tls` + `sha1-ring` (без OpenSSL);
      фиксируем фактические версии зависимостей. (rustls 0.23.48/ring 0.17.14, 19.35 MB aarch64 PIE.)
- [x] Проверки на устройстве (S21, adb `R5CR102C5AA` / `192.168.1.106:5555`):
      add magnet → DHT bootstrap работает (не только trackers) → sequential download →
      `/stream` с Range-заголовками (seek) → fastresume после рестарта (без rehash) →
      pause/resume/rate-limit → поведение в фоне (экран выключен 30 мин) → kill process → resume.
      (Всё подтверждено на устройстве, включая 30-мин фоновый прогон с добиванием загрузки при выключенном экране.
      Отклонение: у librqbit 9.1.0 нет флага sequential-download — seek через stream-aware
      prioritization; зафиксировано в отчёте. Tracker-only HTTPS panics на чистом native — ENC-3B.)
- [x] Замер: RAM, CPU, размер state; лимиты задач (security-модель ADR-024).
      (RAM пик ~38 MB → сброс ~25.5 MB после завершения; CPU ~90–98% ядра; state 855 KB;
      rate-limit проверен. Отчёт: docs/superpowers/reports/2026-12-11-rust-engine-phase3-spike.md.)
- [x] **Gate:** всё выше работает на реальном устройстве. Провал → ветка останавливается,
      отчёт владельцу, возврат к network-режиму; libtorrent не рассматривается (§5.3).
      (GO. Блокеров нет. Решение владельца о переходе к Фазе 4 — см. отчёт, раздел 1.)

**Критерии выхода:** spike-отчёт с фактическими результатами (без выдуманных метрик);
решение владельца о продолжении.

## Фаза 4 — R1: UniFFI bindings + TurboModule-обёртка (Android-first)

- [x] Минимальный FFI-контракт (sync-first): init/start/stop, add/list/status по модели Фазы 1.
      (2026-12-11: `crates/omp-ffi` — UniFFI 0.33.0 proc-macros, `RustEngine` + `StubEngine`,
      rich-error `FfiError`; 20 тестов; план `2026-12-11-rust-ffi-phase4.md`.)
- [x] Generated UniFFI bindings; **hand-written TurboModule-обёртка** (Kotlin/JNA):
      JNI-ловушки документированы (AttachCurrentThread до callback из Rust-потока).
      (2026-12-11: bindings `bindings/kotlin/` (uniffi-bindgen 0.33.0), обёртка
      `bindings/turbomodule/` (staging), R1-док `12-Development/UniFFI TurboModule Contour.md`;
      cross-сборка `libomp_ffi.so` 0.67 MB проверена. Компиляция Kotlin и JNI-вызовы
      НЕ верифицированы — гейт `apps/mobile`.)
- [ ] Device smoke на S21: RN-приложение (после появления RN Phase 2 skeleton — hard prerequisite,
      как в companion-плане) дёргает FFI-контракт; crash-free прогон.
      (Отложен решением владельца 2026-12-11: hard prerequisite — скелет `apps/mobile`
      `2026-12-11-mobile-rn-phase2.md`; см. R1-док, раздел «Статус device-смoke».)
- [ ] Async — только если появится реальный потребитель (R-2); решение фиксируется в P-2.
      (Потребителя нет; sync-first сохранён, корутины на RN-стороне не добавлены.)

**Критерии выхода:** smoke на устройстве зелёный; дока «UniFFI≠TurboModules, ловушки» написана.
(Дока написана 2026-12-11; device-смoke — гейт по `apps/mobile`, статус выше.)

## Фаза 5 — Адаптер `rust-local` за `TorrentEngine`

- [x] Реализация контракта Фазы 1 поверх librqbit `Api`-фасада (сериализуемые типы → FFI).
- [x] Engine Manager: регистрация движка, capabilities, выбор «network / rust-local»,
      fallback-политика TOR-005 (contract-level, из Фазы 1).
- [x] События движка → `contracts/events` (envelope); статусы — унифицированная карта Фазы 1.
      (Envelope-UUID: Hermes не имеет `crypto.randomUUID`, поэтому mobile
      composition-root инжектит Hermes-совместимый `uuidProvider` (`uuid.ts`;
      KJ follow-up PR #28), а core-пакет остаётся platform-agnostic. ОГРАНИЧЕНИЕ:
      доставка событий на устройстве НЕ гейтится smoke-шагом `event-window`
      (best-effort, `events=0` принимается) — фактическая доставка на Android ещё
      не подтверждена прогоном; follow-up: отдельный device-прогон event-flow.)
- [x] Security: loopback-only локальный API (если используется), аутентификация вызывающей
      стороны (аналогично ADR-024 Security), секреты — только secure storage, лимиты кэша/задач.

**Критерии выхода:** TOR-016 и TOR-005 покрыты тестами; contract-тесты зелёные; security-ревю.

**Фаза 5 завершена 2026-12-13** (вариант (b), ADR-027 approved: Engine Manager — TS-слой
`core/engine-manager`; Rust — librqbit 9.1.0-адаптер за `EngineBackend`, feature `librqbit`):
план `docs/superpowers/plans/2026-12-12-rust-local-adapter-plan.md` (задачи 1–15);
доказательства — docs/knowledge/12-Development/UniFFI TurboModule Contour.md
(обновление 2026-12-13: stage 1+2, S21 Ultra, Android 15); отдельный файл
task-15-report.md не создавался — отчётом служило описание PR.
Ограничение (PR #28 review): доставка событий на устройстве не гейтётся
`event-window` smoke (best-effort) и не подтверждена фактическим прогоном;
Hermes-UUID разрыв закрыт инжектом `uuidProvider` (KJ), но event-flow требует
отдельного device-прогона как follow-up.

## Фаза 6 — iOS-верификация (отдельный этап, позже)

- [ ] staticlib + build rule + bridging header (R-6); на CI (ubuntu) iOS-сборка недоступна —
      Mac-раннер или локально у владельца; решение владельца о раннере.
- [ ] Повтор device-проверок Фазы 3 на iOS-устройстве.

---

## Review Focus

- [ ] Контракт: additive-only, версия, owner, ошибки, гарантии синхронности (contracts/README).
- [ ] Schema-first: нет расхождений ajv/serde (fixture-набор общий).
- [ ] Spike-гейт Фазы 3 пройден **фактическими** результатами на устройстве (не «должно работать»).
- [ ] Sync-first FFI; AttachCurrentThread в каждом callback-пути.
- [ ] CI-джоб `rust` не ломает main-прогон; кэш target/.
- [ ] Лицензии: Apache-2.0 librqbit зафиксирован; GPL-трек не затронут.
- [ ] ADR P-1/P-2 approved до кода; Decision Log обновлён владельцем.

## Открытые вопросы владельца

1. ~~Q-2: `core/rust/` vs top-level `packages/bindings/`~~ — решено 2026-12-11:
   `core/rust/` (ADR-025 решение 1).
2. ~~Q-3: toolchain/MSRV pin~~ — решено 2026-12-11: pin stable 1.100.1,
   MSRV workspace 1.100.1 (ADR-025 решение 2).
3. ~~UDL vs proc-macros~~ — решено 2026-12-11: proc-macros (ADR-025 решение 3).
4. iOS-раннер для Фазы 6 (Mac-раннер CI vs локально) — открыт (ADR-025).
5. ~~Соотношение с companion-планом: rust-local — резерв D-B; приоритет mobile-трека
   (companion vs rust-local) фиксируется владельцем при старте Фазы 3.~~ — решено
   2026-12-11 (подтверждение владельца в чате): **rust-local приоритетен как
   технический трек** (вариант 2: спайк Фазы 3 на S21 — активный трек); D-A/companion
   остаётся продуктовым направлением до получения legal opinion (GPL, ADR-015 D3).
6. ~~Утверждение ADR-025/ADR-026 владельцем (черновики proposed)~~ — решено
   2026-12-11: approved (commit `5fdf927`, записи в Decision Log).

## Риски

| Риск | Митигция |
|---|---|
| librqbit mobile не зрелая (главный) | Spike-гейт Фазы 3 на реальном устройстве до любого продукта |
| UniFFI bindings ≠ TurboModules (R-1) | Отдельный R1 со smoke на S21; hand-written обёртка |
| Async/JNI-crash (R-2) | Sync-first FFI; AttachCurrentThread в доке R1 |
| Двойная валидация контрактов (R-3) | Единая JSON Schema + общие fixture-тесты в CI |
| CI cost (R-4) | Отдельный job, кэш, не блокировать main на спорных линтах |
| iOS-сборка (R-6) | Отдельная Фаза 6, решение о раннере |

## Связанные документы

- `docs/architecture/hybrid-torrent-engine-audit.md` — D-A/D-B, §5.2 librqbit, §6–7.
- `docs/architecture/rust-core-migration-audit.md` — R0/R1, P-1/P-2, R-1..R-9 (proposed).
- `docs/knowledge/11-ADR/ADR-025 Rust Core Stack.md` — toolchain/workspace/CI/лицензии (proposed).
- `docs/knowledge/11-ADR/ADR-026 Mobile FFI Contour.md` — FFI-контур (proposed).
- `docs/knowledge/11-ADR/ADR-024 Mobile Engine Strategy.md` — mobile-стратегия движка.
- `docs/superpowers/plans/2026-12-11-torrserver-companion-plan.md` — companion-трек (D-A).
- ADR-011 D2 (Schema-first), ADR-015, ADR-017, ADR-019, ADR-022 D6/D7.