---
type: decision-index
status: active
tags: [adr]
---

# Decision Log

## Утверждено
- ADR-001: Obsidian Vault в `docs/knowledge/`.
- ADR-002: OMP — расширяемая модульная платформа.
- ADR-003: TorrServer Local/Cloud — отдельные адаптеры и модели.
- ADR-004: Cloud TorrServer полностью требует активную подписку, включая metadata/listing.
- ADR-005: Email и Telegram планируются как связанные способы входа.
- ADR-006: Русский и английский — основные языки; English fallback.
- ADR-007: Shared-инфраструктура — гибридная модель (C): stateless-сервисы в общем пуле, stateful — выделенно на tenant.
- ADR-008: Плагины — sandbox отложен; только официальные модули; contracts с manifest/permissions/signature закладываются с Phase 1.
- ADR-009: Платежи — фиат и крипта с начала через adapters; реализация заблокирована до юр. проверки и определения юрисдикции.
- ADR-010: Deployment backend — Docker Compose на одном сервере с cloud-ready дисциплиной.
- ADR-011: Core implementation stack — pnpm workspaces, JSON Schema + ajv, vitest + ESLint (SPEC-CORE-P1).
Пропуск нумерации: ADR-012..014 не использовались (намеренный пробел).
- ADR-015: TorrServer integration mode - сетевой на всех платформах; on-device: desktop - managed sidecar B, Android Phone - user-installed A только при наличии engine (AAR/exec spike), iOS - только сетевой до появления одобренной формы C (XCFramework после юрзаключения); на TV не устанавливается; бандлинг бинарника только после юрзаключения по GPL.
- ADR-016: Device user data store - IndexedDB v1 за интерфейсом UserDataStore на всех платформах (amended by ADR-023: mobile — SQLite/Storage за тем же интерфейсом); SQLite позже только как кэш за тем же интерфейсом; секреты в БД устройства запрещены; no at-rest encryption компенсируется минимизацией и backup-экспортом.
- ADR-017: User data sync - server-authoritative LWW + outbox + cursor + tombstones, без CRDT; WS только уведомление; privacy: retention tombstones 30/90 дней, каскадное удаление аккаунта, запрет логов с историей/infohash.
- ADR-018: TorrServer discovery and local engine - mDNS `_torrserver._tcp` + loopback probe + ручной URL; TV - QR/cloud/ручной URL без секретов; subnet probe opt-in только desktop/mobile/Android TV; жизненный цикл локального экземпляра (порт 8090..8100, dataDir, health, checksum-обновления, GPL notice); найденные экземпляры недоверенные, creds никогда автоматически.
- ADR-019: Torrent library sync and dedup - канонический ключ `infohash` (btih lowercase hex), слияние по infohash (вариант A); source-ссылки device-local; magnet/трекеры по умолчанию не синхронизируются; удаление из библиотеки не удаляет с TorrServer; fuzzy - только предупреждение; metadata mismatch - `conflict TORRENT_METADATA_MISMATCH`.
- ADR-020: User profiles and family screen - личные профили (до 8, `adult|kids`) + виртуальный семейный экран-агрегат `FAMILY_PROFILE_ID` (read-only, не хранит данные); `familyVisible` (adult true / kids false по умолчанию); активный профиль per-device; PIN - только `pinHash` (Argon2id); legacy мигрирует в первый личный профиль.
- ADR-021: QR pairing and TV discovery - TV/Android TV не устанавливают TorrServer; discovery TV: NsdManager / native mDNS-SSDP bridge, иначе QR/cloud/manual URL; пейринг через backend device-code flow (TV показывает QR, телефон подтверждает, TV получает revocable device token polling'ом); в QR нет секретов; гейты CWE-287 (TV-only poll secret) и CWE-319 (TLS-only creds).
- ADR-022: Mobile stack — React Native (bare `apps/mobile`, Hermes, New Architecture, portrait-only; amended 2026-12-11: large-screen exception — portrait на телефонах (sw < 600dp), планшеты на Android 16+ могут поворачиваться, finding CodeRabbit PR #26; уточнение ОС — PR #27); WebView для основного mobile UI запрещён; TV/desktop не затрагиваются; shared остаются core/contracts/дизайн-токены.
- ADR-023: Mobile user data storage — поправка ADR-016: mobile за тем же интерфейсом `UserDataStore` (SQLite userdata/outbox/syncState + Storage-порт настроек, выбор AsyncStorage/MMKV в Фазе 2); IndexedDB остаётся для TV/desktop WebView.
- ADR-025: Rust Core Stack — cargo workspace `core/rust/` (крейты `omp-engine`, `omp-ffi`); toolchain pin stable 1.100.1, edition 2024; CI-джоб `rust` (fmt/clippy/test + кэш `target/`, блокирующий, исключения линтов только через `#[allow]`); UniFFI proc-macros; лицензионная позиция: librqbit Apache-2.0 (GPL-трек TorrServer не затрагивается), MPL-2.0 UniFFI — file-level copyleft: при дистрибуции object-кода из покрытых файлов source offer для них обязателен, проприетарные файлы не раскрываются (разграничение зафиксировано для юридического ревью).
- ADR-026: Mobile FFI-контур — UniFFI proc-macros → generated bindings → hand-written TurboModule-обёртка (generated bindings ≠ TurboModules); sync-first FFI (async — только при реальном потребителе); JNI-ловушки (AttachCurrentThread на каждом callback-пути) гейтятся crash-free smoke на S21; JNA ≥ 5.12.0 / kotlinx-coroutines ≥ 1.6.4 добавляются только в Фазе 4; iOS staticlib — отдельная верификация (Фаза 6 плана rust-engine).
- ADR-027: Engine Manager Placement — вариант (b): Engine Manager в TS-слое (новый пакет `core/engine-manager`, чистый TS — ADR-011 D5); Rust получает чистый librqbit-адаптер за trait `EngineBackend` (feature `librqbit` off по умолчанию; отдельный CI-джоб `rust-librqbit`); сессия создаётся в `start()`, не в `initialize` (D-1); stop-rule D7 (провал этапа — стоп).
- ADR-028: CI Caching Strategy — кэши GitHub Actions: setup-java cache: gradle (wrapper + deps) + отдельный SHA-pinned шаг actions/cache для ~/.gradle/caches/build-cache-1 (ключ по github.sha merge-коммита, restore-keys warm-start, --build-cache на Build APK); rust target/registry-кэши по хэшам Cargo.lock; кэши изолированы по ref рана-создателя (чужие PR-кэши не видны, main-кэши видны); гигиена 2026-12-14: удалено 108 мёртвых записей (~3.9 GB), осталось ~2.17/10 GB; проверки не ослаблены (PR #36 01c1630, PR #37 960fcee).
- ADR-029: Wipe Generation Counter — per-account счётчик wipe_generation в sync_seq (миграция 0004); bump только при реальном wipe, идемпотентный повтор не bump'ит; generation в push body, pull query и во всех ответах (push/pull/bootstrap + wipe-ответ); mismatch → 409 FULL_RESYNC_REQUIRED (закрывает residual window PR #46); missing == 0 (backward-compat); amend'ит ADR-017 §3; клиентская часть — отдельный follow-up.
- ADR-031: Device Token Authority и жизненный цикл профиля — fail-closed liveness-гейт записей для device-token с привязкой (строка профиля существует && deleted=false, иначе per-op hold-код DEVICE_PROFILE_NOT_LIVE; op остаётся в outbox, клиент показывает эскалацию); intra-batch flip: delete-op привязанного профиля переводит вердикт запроса в «мертва» для остатка батча; проверка живости ДО owner-сравнения, epoch-гейта и rule 2; чтение (VerifyToken/pull/bootstrap/preview) не меняется; session и непривязанные device — без изменений; account-scoped вне гейта (follow-up); TOCTOU Approve закрывается гейтом без локов; решение 4.4 (wipe ≠ device revocation) не затрагивается; закрывает architecture findings 1–2 PR #61; без миграций схемы; клиентская обработка кода — фаза обвязки pairing.
- ADR-033: TorrServer LAN Discovery — backend mDNS-мост (opt-in, `TORRSERVER_MDNS`, off по умолчанию; `libp2p/zeroconf/v2` MIT) как путь discovery для TV/web-рантайма (`GET /v1/torrserver/instances`, session/device token, 10/min/аккаунт, метаданные + /echo-статус, по экземпляру на IPv4); клиентские нативные провайдеры по ADR-018 — отдельная задача; spike на Windows/webOS 4 выполнен 2026-12-25 (анонс TorrServer MatriX.152 обнаружен, endpoint проверен с ПК и живого TV, негатив 404, firewall UDP 5353 покрыт системным правилом); не меняет ADR-018.
- ADR-037: Billing Topology and Entitlement Refinement — omp-billing владеет платёжным состоянием и entitlement (billing_* таблицы), Go-бэкенд запрашивает через внутренний endpoint и остаётся enforcement-точкой (уточнение ADR-004); fail-closed с last-known кэшем при недоступности биллинга; mTLS service-to-service; scope — топология + entitlement (провайдеры/юрисдикция в ADR-009); standalone до юр-гейтов; addressing через тот же base URL + reverse proxy; план-модель «OMP Cloud» (месячный+годовой, без trial, cancel+новый заказ без proration).

## Открыто
- Точная политика динамических расширений на каждой платформе (частично покрыто ADR-008).
- Юрисдикция/рынок для платежей (предусловие реализации ADR-009).
- Жизненный цикл движка на FFI-шве: ENC-3B (init rustls-platform-verifier) + teardown latency (drain при invalidate/stop) — открытые вопросы, см. [[11-ADR/Engine Lifecycle Open Decision|Engine Lifecycle Open Decision]]; ожидается ADR.

Технологические ориентиры не заменяют техническую проверку и детальные ADR.
