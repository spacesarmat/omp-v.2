---
type: plan
status: proposed
date: 2026-12-15
tags: [plan, backend, userdata, phase-4, privacy, profiles, torrents, migration, pairing, security]
---

# OMP Фаза 4 — задачи 4.4–4.8 (backend `userdata`): Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Завершить Фазу 4 backend-синхронизации пользовательских данных: privacy (`DELETE /v1/userdata` + durable аудит удаления), валидация профилей, торренты и дубликаты, миграция legacy-данных, QR-пейринг TV (ADR-021). Задачи — мастер-план `docs/superpowers/plans/2026-12-08-torrserver-userdata-sync.md` (строки 724–761); связывающий контракт — `docs/knowledge/06-Backend/User Data and Sync.md`.

**Prerequisites:** PR #43 (задача 4.3) должен быть смёржен в main. Он даёт: `SessionStore` + `OnRevoke` (отзыв закрывает живой WS-сокет), per-account `PushLimiter` (push 60/мин, bootstrap 10/мин), `Hub` с лимитами соединений (8/аккаунт, 1024 общих) и keepalive, аудит удаления с буферизацией и flush после commit (3dec62b), 409 `FULL_RESYNC_REQUIRED`, валидацию тела push (ровно один JSON-объект; >256 KiB → 413). Точка старта каждой задачи — зелёный main.

**Tech Stack (проверено по manifests/коду на 2026-12-15):** Go (toolchain bump до 1.27.5 — отдельный PR), pgx v5.13.0, coder/websocket v1.8.16, google/uuid v1.6.0, testcontainers-go v0.45.0 + postgres:17-alpine (тесты). **Новых зависимостей план не требует**: валидация `pinHash` — только формат (Argon2id PHC-строка), сервер не вычисляет и не сверяет хэши, библиотека не нужна; IP-rate-limit для pairing переиспользует паттерн `PushLimiter` (слайд на другой ключ — IP).

**Spec:** `docs/knowledge/06-Backend/User Data and Sync.md` — контракт `/v1/sync/*` (строки 128+), контракт `/v1/pairing/*` (строки 577–651, 10 правил); ADR-010 (монолит), ADR-019 (слияние торрентов), ADR-020 (профили), ADR-021 (QR-пейринг); `docs/knowledge/08-Security/Security Principles.md`.

## Global Constraints

- TDD в каждой задаче: сначала падающий тест → реализация → зелёный прогон. Задача не завершена без зафиксированного прогона: `cd backend && go test ./internal/userdata -count=1 -timeout 300s` → PASS.
- Security-гейты pairing (CodeRabbit PR #5, PR #8; spec правила 7–10) блокирующие: CWE-287 (poll secret), CWE-319 (TLS-only токены), SSRF-валидация `sourceUrl`, quarantine кодов, CSPRNG-энтропия ≥256 бит для `pollSecret` (docs-гейт, коммит 03a77a7 — требование относится именно к poll-секрету; `userCode` — короткие 6–8-значные коды с низкой энтропией по замыслу (~20–27 бит), защищаются rate limit'ом, quarantine и коротким TTL, ≥256 бит к нему не применяются).
- Серверные колонки `data_epoch` / `progress_history_wiped` не включаются в SET клиентских UPDATE-опов (существующее правило 4.2/PR #42).
- CI не ослаблять; не отключать тесты ради зелёного прогона.
- Текстовые файлы: UTF-8, без BOM, LF. Правки существующих файлов — по байтовому протоколу (диагностика → точное предложение → разрешение → запись → побайтовая верификация).
- Никаких commit/push/PR/merge без явного разрешения владельца.
- Не выдумывать результаты тестов/CI/устройств; все числа в отчёте — из реальных прогонов.
- Изменения контракта/поведения сопровождаются обновлением `docs/knowledge/06-Backend/User Data and Sync.md` в том же PR.

## Review Focus

- [ ] `DELETE /v1/userdata` идемпотентен и трогает только таблицы схемы userdata (агрегаты биллинга — будущие, в Current state их нет).
- [ ] Аудит удаления транзакционен: нет записи об откатанном удалении; нет «тихого» пропуска при отказе sink (закрыт residual gap треда Greptile PR #43).
- [ ] Валидация профилей не пропускает: дубликат имени (case-insensitive), 9-й профиль, kids без `familyVisible=false` по умолчанию, pinHash не-Argon2id, запись под `FAMILY_PROFILE_ID`.
- [ ] Торренты: concurrent push одного infohash → одна запись; metadata mismatch → `TORRENT_METADATA_MISMATCH` + `metadata_conflict=true` без перезаписи исходных полей; удаление не трогает TorrServer.
- [ ] Миграция 4.7 идемпотентна, rollback-safe, не использует `FAMILY_PROFILE_ID` как владельца.
- [ ] Pairing: poll без валидного `X-Pairing-Secret` → 404 без раскрытия существования; device token ≠ refresh token пользователя; состояние переживает рестарт backend (только в PG); quarantine кодов соблюдается.
- [ ] Все новые коды ошибок добавлены в spec-контракт в том же PR.

## Verified Current State (2026-12-15)

Проверено по коду (main `f94fec3` + ветка 4.3 `3dec62b`), а не по докам:

- **Роуты** (`handler.go`): только `POST /v1/sync/push`, `GET /v1/sync/pull`, `POST /v1/sync/bootstrap`, `GET /v1/events`. **Gap:** `GET /v1/sync/state` есть в spec-контракте, но не реализован — требуется решение владельца (см. «Открытые решения», п.7).
- **`entitySpecs`**: все 12 сущностей, включая `torrent` (key: infohash) и `torrentMediaLinks` (key: infohash+media+tmdb+season/episode); `commitOp` исключает torrent-сущности из intent-гейтинга со ссылкой на ADR-019 (merge/idempotence), bootstrap имеет torrent-специфичную ветку. Нормализация/валидация полей торрентов и metadata-conflict НЕ реализованы.
- **Валидация профилей**: `PROFILE_FAMILY_READONLY`, epoch/wipe-логика (PR #42) есть; `PROFILE_NAME_TAKEN`, `PROFILE_LIMIT`, лимит 8, проверка формата `pinHash`, allowlist `maturityRating`/`kind` — ОТСУТСТВУЮТ (grep: ноль совпадений).
- **Логирование**: в backend нет ни одного вызова log/slog — тест «логи не содержат персональные данные» является guard-тестом на будущее логирование (и правило 6 spec pairing: `pairingId`/`userCode` не логируются связке с accountId).
- **Миграции**: единственный файл `0002_userdata.sql` — 16 таблиц: `profiles`, `user_progress`, `user_history`, `user_watchlist`, `user_favorites`, `user_ratings`, `user_lists`, `user_list_items`, `user_prefs`, `torrents`, `torrent_media_links`, `sync_seq`, `sync_ops`, `devices`, `device_tokens`, `device_pairings`. `profile_id` NOT NULL во всех данных-таблицах. Таблиц биллинга НЕТ — исключение «кроме агрегатов биллинга» относится к будущим таблицам.
- **Pairing-схема готова** (`device_pairings`: `poll_secret_hash`, `poll_secret_expires_at`, `device_token_id`, `approved_at`; unique partial index на `user_code` WHERE status='pending'; `device_tokens`: `token_hash`, `token_enc`, `status`, `revoked_at`). Хендлеров/сервиса pairing нет.
- **Аудит удаления**: `MemoryDeletionAuditor`; записи буферизуются в tx и сбрасываются в sink после успешного commit (3dec62b). Residual gap: отказ sink после commit оставляет аудит неполным (никогда ложным) — закрывается задачей 4.4.

## File Structure

| Файл | Действие | Ответственность |
|---|---|---|
| `backend/internal/userdata/privacy.go` | create | 4.4: wipe аккаунта, durable audit sink |
| `backend/internal/userdata/profiles.go` | create | 4.5: валидация профилей, лимиты, имена |
| `backend/internal/userdata/torrents.go` | create | 4.6: нормализация infohash, metadata conflict |
| `backend/internal/userdata/pairing.go` | create | 4.8: pairing-сервис (start/poll/preview/approve/cancel, quarantine) |
| `backend/internal/userdata/devices.go` | create | 4.8: devices list/revoke, device tokens |
| `backend/internal/userdata/handler.go` | edit | маршруты 4.4/4.8 (+ возможно `/v1/sync/state`) |
| `backend/internal/userdata/sync.go` | edit | хуки валидации в `commitOp`/push pipeline |
| `backend/migrations/0003_deletion_audit.sql` | create | 4.4: таблица аудита удалений |
| `backend/migrations/0004_legacy_profile_backfill.sql` | create | 4.7: backfill `profile_id IS NULL` (номер — по факту очерёдности) |
| `backend/internal/userdata/privacy_test.go`, `profiles_test.go`, `torrents_test.go`, `pairing_test.go`, `migration_test.go` | create | тесты задач |
| `docs/knowledge/06-Backend/User Data and Sync.md` | edit | новые коды ошибок, контракты, правила |

Порядок выполнения: 4.4 → 4.5 → 4.6 → 4.7 → 4.8 (4.7 и 4.8 независимы между собой, но обе зависят от зелёного 4.5/4.6 для стабильности тест-скаффолдинга).

---

## Task 4.4: Privacy — `DELETE /v1/userdata` + durable аудит

**Цель:** полный wipe данных аккаунта по требованию (spec privacy), идемпотентно, с транзакционным аудитом; закрыть residual gap аудита из Greptile PR #43.

**Current state:** wipe прогресса/истории при удалении профиля реализован (PR #42, epoch-механика); аудит удаления — in-memory, flush после commit; `DELETE /v1/userdata` нет; durable-аудита нет.

**Статус (2026-12-17):** выполнено и смёржено в main — privacy wipe + durable in-transaction аудит (cdb0008); wipe generation + cursor reset (PR #47/#48, ADR-029); `GET /v1/sync/state` (follow-up после PR #48). Чекбоксы ниже закрыты по факту кода в main; решения п.1/п.2/п.8 реестра — RESOLVED (см. раздел «Открытые решения»).

**Работы:**

- [x] Миграция `0003_deletion_audit.sql`: таблица `deletion_audit` (account_id, entity, seq, at, op-контекст без персональных данных; индекс по account_id). Записи только account/entity/seq/timestamp — никогда персональные данные (privacy rule, как у `DeletionAuditEntry`). — выполнено: cdb0008
- [x] Durable sink: `DeletionAuditor` для push-пути переключается на запись в `deletion_audit` В ТЕХ ЖЕ транзакции push (буфер внутри tx остаётся, flush после commit заменяется записью до commit в той же tx) — это закрывает residual gap «отказ sink после commit» полностью: либо всё вместе с commit, либо ничего. Интерфейс `DeletionAuditor` и `MemoryDeletionAuditor` (тесты) сохраняются; production-sink — новый. **Условие эксплуатации (CodeRabbit PR #54):** механизм активен только если composition установил sink — `NewService` оставляет `auditor` unset, `Push` пропускает аудит deletions при `s.auditor == nil` (sync.go), установка — `SetDeletionAuditor(NewPGDeletionAuditor(pool))`; сейчас `SetDeletionAuditor` вызывают только тесты, production-wiring отсутствует (backend/cmd — заглушка). Покрытие push-пути «полностью» — OPEN до появления production-wiring; wipe-путь от auditor не зависит (аудит-wipe пишется напрямую в tx, privacy.go). **Решение владельца (п.2 реестра):** объём — только DELETE-путь или и push-путь тоже; рекомендация: единый путь (push + delete), иначе gap остаётся у push. — выполнено: cdb0008 (единый путь push+delete — рекомендация п.2 принята; in-transaction sink в privacy.go)
- [x] `DELETE /v1/userdata` (handler + privacy.go): в одной транзакции удаляет строки аккаунта из всех 11 data-таблиц схемы userdata и `sync_ops`; пишет аудит-wipe в `deletion_audit` той же tx; идемпотентен (повторный вызов → 200, ничего не меняет). — выполнено: cdb0008 (privacy.go + handler.go)
- [x] **Решение владельца (п.1 реестра):** семантика `sync_seq` после wipe. Рекомендация: сброс `last_seq` в 0 + явный флаг в ответе (`{"deleted": true, "cursorReset": true}`), клиент после 200 делает полный bootstrap (cursor=0). Альтернатива — не сбрасывать seq (сохраняется монотонность для внешних потребителей), но тогда push-гейт курсора отклонит батчи клиента с курсорами > 0… фактически клиент обязан сделать full resync; поведение должно быть зафиксировано в spec. — RESOLVED по рекомендации: `WipeResult.CursorReset` в ответе, клиент после 200 делает полный bootstrap; механика wipe_generation (ADR-029, PR #47) фиксирует пост-вайп состояние (spec)
- [x] Guard-тест логирования: если в backend появится логирование payload-ов, тест падает при появлении `tmdbId`/`infohash`/истории в логах. Реализация: тест-заглушка slog-хука + проверка что wipe/push-пути не логируют персональные данные (TestWipeAndPushNeverLogPersonalData покрывает push+wipe; pairing-пути попадут под guard с задачей 4.8 — кода pairing ещё нет). (Сейчас логирования нет — тест фиксирует инвариант на будущее.) — выполнено: cdb0008 (privacy_test.go, captureHandler); усилен против глушения через slog.With(...) — Greptile PR #46 P2
- [x] Spec: контракт `DELETE /v1/userdata` + коды ошибок + семантика cursor reset в `docs/knowledge/06-Backend/User Data and Sync.md`. — выполнено: cdb0008 (spec +45 строк); generation-разделы добавлены позже (ADR-029)

**Тесты:**

- [x] После удаления: pull с актуальной generation пуст при cursor 0 (после wipe last_seq=0; cursor > last_seq → 409 FULL_RESYNC_REQUIRED — wipe-signal в sync.go; тест пинит cursor 0); pull с устаревшей generation → 409 FULL_RESYNC_REQUIRED (не пустая страница); bootstrap НЕ пуст: гарантия задачи 4.5 пересоздаёт первый личный профиль («Мой профиль», cursor 1) в отдельной tx до snapshot (см. заметку видимости 4.5); `sync_ops` очищены; повторный DELETE → 200 (идемпотентность). — выполнено: cdb0008 (privacy_test.go: TestWipeUserDataClearsAllTablesAndResetsSeq, TestWipeUserDataIdempotent; generation_test.go: stale-generation 409)
- [x] Аудит: запись wipe в `deletion_audit` атомарна с wipe (сбой в середине tx → ни удаления, ни записи); push-путь: сбой sink не оставляет записей об откатанных удалениях (существующие тесты 3dec62b остаются зелёными). — выполнено: cdb0008 (in-transaction deletion audit sink; privacy_test.go)
- [x] Удаление НЕ трогает `devices`/`device_tokens`/`device_pairings`? — **решение:** wipe данных ≠ отзыв устройств; рекомендация: device-сущности НЕ удаляются (устройство привязано к аккаунту, не к данным), зафиксировать в spec. Вынести на подтверждение владельца вместе с п.1. — решение подтверждено и зафиксировано: device-сущности НЕ удаляются (privacy.go «owner decision», spec)

**Риски:** wipe всей схемы — необратимая операция; тесты только на testcontainers; в production требуется отдельное подтверждение (feature flag / dry-run — вне scope 4.4, отметить в spec).

**Run:** `cd backend && go test ./internal/userdata -count=1 -timeout 300s` → PASS.

---

## Task 4.5: Профили (backend-валидация)

**Цель:** серверная валидация профилей по spec (мастер-план 4.5): имена, kind, maturityRating, лимит, pinHash, family-профиль.

**Current state:** `entitySpecs["profile"]` покрывает wire-поля; `PROFILE_FAMILY_READONLY` и epoch/wipe есть; валидаций имени/лимита/формата нет (проверено grep-ом).

**Статус (2026-12-16):** выполнено локально, ветка `feat/phase4-task-4.5-profile-validation` (от `d9393fb`/origin/main); push/PR — только по явному разрешению владельца. Коммиты — в аннотациях чекбоксов ниже; пункты реестра (открытые/закрытые), решения контроллера и заметка видимости — в разделе «Реестр follow-up» ниже.

**Работы:**

- [x] Валидация полей profile-опов в push-pipeline (до commitOp): `name` 1–40 руn после trim; `kind` ∈ {adult, kids} для личных (family — виртуальный, не создаётся клиентом); `maturityRating` из allowlist (**решение владельца п.3 — RESOLVED 2026-12-16**: allowlist `0+`/`6+`/`12+`/`16+`/`18+`, NULL/отсутствие поля = без ограничений, пустая строка отклоняется; зафиксировано в spec — коммит e06792a); `familyVisible` bool (уже типизировано wire-декодером); `pinHash` — только Argon2id PHC-формат (`$argon2id$v=19$m=…,t=…,p=…$…`), открытый PIN отклоняется; библиотечная Argon2-зависимость НЕ добавляется (сервер формат не вычисляет — Repository-First/Dependency Control). — выполнено: 2428adf
- [x] Case-insensitive дубликат имени → `rejected PROFILE_NAME_TAKEN` (уникальный индекс имён — проверить наличие в 0002; если нет, миграция 0003 или отдельная — по факту). — выполнено: 4cf6be0 (индекс `profiles_name_unique` уже присутствовал в 0002 — отдельная миграция не потребовалась)
- [x] Лимит 8 личных профилей на аккаунт → `rejected PROFILE_LIMIT` (счёт живых профилей аккаунта в tx). — выполнено: 4cf6be0 (счёт покрывает create и revive — см. решение B в реестре follow-up)
- [x] Kids-профиль по умолчанию `familyVisible=false` (дефолт при отсутствии поля). — выполнено: 4cf6be0 (дефолт по kind: adult → true, kids → false)
- [x] `FAMILY_PROFILE_ID`: нельзя создать/удалить/переименовать и нельзя писать под ним (`PROFILE_FAMILY_READONLY` — существующий код, покрыть тестами всех трёх веток). — выполнено: 5958ec6 (тесты всех трёх веток end-to-end)
- [x] Удаление профиля: tombstone профиля И всех его записей (progress/history/watchlist/favorites/ratings/lists/listItems/prefs) в ОДНОЙ транзакции; stale push с меньшим seq не воскрешает (покрыть тестом; epoch-механика PR #42 — основа). — выполнено: 90c9062 (миграция 0005, маркер `cascade_deleted_by`; revival-каскад — OPEN #1 реестра follow-up)
- [x] Bootstrap: возвращает личные профили; при отсутствии личного профиля создаётся «Мой профиль» (adult) — идемпотентно (проверить, что уже есть из 4.1; если нет — добавить в bootstrap-путь). — выполнено: 0078b36 (постановка «Мой профиль» в bootstrap; post-wipe поведение — см. заметку видимости в реестре follow-up)
- [x] Spec: новые коды `PROFILE_NAME_TAKEN`, `PROFILE_LIMIT` (+ уточнение allowlist maturityRating) в контракт push. — выполнено: e06792a (коды, allowlist, каскад, bootstrap-гарантия в spec)

**Тесты (мастер-план 4.5):** создание adult/kids; дубликат имени → rejected; 9-й профиль → rejected; family-readonly во всех ветках; familyVisible сохраняется и синхронизируется; kids-дефолт; запись progress/history/watchlist под FAMILY_PROFILE_ID отклоняется; удаление tombstone-ит всё в одной tx; stale push не воскрешает; bootstrap-дефолт профиля.

**Риски:** валидация меняет поведение push для уже разосланных клиентов — backwards-compat: старые клиенты шлют имена ≤40? — зафиксировать в spec; отклонение старых «кривых» данных = намеренное ужесточение (security-гейт), отметить в PR.

**Run:** `go test ./internal/userdata` → PASS.

---

## Task 4.6: Торренты и дубликаты

**Цель:** валидация и слияние торрентов по ADR-019 (мастер-план 4.6).

**Current state:** `torrent`/`torrentMediaLinks` entitySpecs есть; intent-гейт для них отключён (ссылка на ADR-019 в commitOp); `metadata_conflict` колонка в wire-полях есть; нормализации/валидации/мета-конфликта нет; TorrServer-клиента в backend нет (удаление физически не может дёрнуть TorrServer — зафиксировать тестом-заглушкой, что вызовов нет).

**Статус (2026-12-17):** выполнено и смёржено: PR #52 (merge 8320928), ветка `feat/phase4-task-4.6-torrents-duplicates`, коммиты b2d3ac8..be7706c (включая migration 0006 — 2914c11). Чекбоксы ниже закрыты по факту кода в main; follow-up'ы и решения раундов ревью — в реестре 4.6 ниже; решения п.4/п.9 реестра — RESOLVED (spec + код).

**Работы:**

- [x] Правило приёмки `infohash` (единое; конвертация — на сервере, единственная точка доверия; клиент шлёт канонический hex): каноническая форма — 40 символов нижнего регистра hex, принимается как есть; upper-case hex (40 символов) — сервер нормализует (приводит к нижнему регистру) и принимает, сливая с существующей канонической записью (это нормализация той же канонической формы, а не отдельный принимаемый формат и НЕ rejected); нечётная длина, не-hex мусор, иные длины → `rejected` с кодом (spec rule 7: неканонический ключ → rejected). Вход base32 (мастер-план упоминает hex/base32): принимать и декодировать (32 символа, RFC4648) или требовать канонический hex от клиента — открытый вопрос п.9; до решения тесты покрывают только каноническое правило выше. — выполнено: b2d3ac8; base32 — п.9 RESOLVED: сервер base32 НЕ принимает (rejected ENTITY_UNKNOWN; sync.go, spec), клиент конвертирует base32→hex до push; legacy upper-case-ключи консолидированы migration 0006 (2914c11)
- [x] Валидация полей: `sizeBytes >= 0`, `fileIndex >= 0`, `title` 1–300, `category` из allowlist (**решение владельца п.4**: значения allowlist взять из клиентской модели TorrServer и зафиксировать в spec); magnet/tracker-поля: wire-схема их не содержит — неизвестные поля тела сейчас игнорируются декодером; решение: игнорировать (статус-кво) или явно отклонять — зафиксировать в spec (рекомендация: игнорировать, как прочие неизвестные поля, единое поведение). — выполнено: b2d3ac8 + 8b8ba1c (границы sizeBytes/fileIndex, NUL) + 56a5792 (валидация delete-op'ов); category — п.4 RESOLVED: allowlist отсутствует, свободная строка без NUL (клиентская модель TorrServer не несёт category enumeration; spec)
- [x] Concurrent push одного infohash с двух устройств → ОДНА запись; оба opId получают `applied`/`merged` с корректным seq; дублей нет (upsert по infohash; merge media links — ADR-019). — выполнено: b2d3ac8
- [x] Тот же infohash с другим `sizeBytes` → `conflict TORRENT_METADATA_MISMATCH`, выставляется `metadata_conflict=true`, исходные поля НЕ перезаписываются. — выполнено: b2d3ac8; server-owned флаг — 8b8ba1c (CR2); revision-bound ack — 5dfa779; раунд-2 фиксы — c7e1bf5 (Greptile P1), be7706c (CodeRabbit)
- [x] Два разных infohash для одного медиа → обе записи + media links; `preferred` по seq; exact duplicate media link идемпотентен. — выполнено: b2d3ac8
- [x] Удаление: tombstone `torrents` И связанных `torrent_media_links` в одной tx; повторное добавление (revive) снимает tombstone; удаление не вызывает TorrServer (тест-заглушка/отсутствие клиентского кода — grep-гейт). — выполнено: b2d3ac8 + 56a5792 (tombstone связей под мёртвым родителем) + 1d33ff6 (legacy long-title deletable); TorrServer grep-гейт: TestBackendProductionCodeHasNoTorrServerClient (torrents_test.go)
- [x] Spec: коды `TORRENT_METADATA_MISMATCH`, уточнение merge-семантики в контракт push. — выполнено: b2d3ac8 + уточнения в 8b8ba1c/56a5792/1d33ff6/5dfa779/be7706c

**Тесты (мастер-план 4.6):** все четыре сценария выше + ключи: нечётная длина/не-hex мусор → rejected; upper-case hex → applied после нормализации и сливается с канонической записью (НЕ rejected); base32 — по решению п.9 (если принят: декодирован + applied; если нет: rejected с кодом). Правила приёмки и тесты согласованы: нормализация upper-case не противоречит rejected-ветке, потому что rejected — только для truly неканонических мусора и длин.

**Риски:** гонки двух пушей — тест с двумя параллельными tx на testcontainers (существующий паттерн из 4.2).

**Run:** `go test ./internal/userdata` → PASS.

---

## Task 4.7: Миграция legacy-данных

**Цель:** backfill строк legacy-дампа с `profile_id IS NULL` на первый личный профиль аккаунта (мастер-план 4.7).

**Статус (2026-12-18, решение владельца п.5): ОТЛОЖЕНО.** Реального legacy-источника нет — backend не в production, в схеме 0002+ `profile_id` NOT NULL везде (миграции 0001 в репо нет). Задача отложена до реального production-cutover / появления legacy-источника; спекулятивный миграционный код не пишется.

**Целевой подход (при появлении источника): клиентская миграция** (ADR-030 принцип 5 + Implementation п.4): клиент создаёт первый профиль обычным флоу и пушит legacy-строки обычными op'ами; сервер ничего не создаёт. Исходный серверный вариант (ниже, `000N_legacy_profile_backfill.sql`) — SUPERSEDED, сохранён как исторический справочный.

**Контракт дампа (владелец предоставляет/подтверждает при появлении источника):**

1. Источник и носитель (SQL-дамп / JSON / SQLite / CSV);
2. Перечень сущностей: progress, history, watchlist, favorites, ratings, lists, listItems, prefs — все ли присутствуют;
3. Профили: есть ли в дампе строки профилей; nullable ли `profile_id` у строк данных;
4. Дубли: один и тот же infohash/медиа в нескольких профилях — правило разрешения;
5. ID: legacy-ID сущностей (UUID или свои ключи; infohash — текущая каноническая форма);
6. Объём: примерное число строк (пропускная способность клиентского push);
7. Даты/кодировка: ISO8601? таймзона? UTF-8?

Запись решения владельца: ADR-030, Q7 (раздел «Открытые вопросы» — этот же PR); 7-пунктовый контракт приведён выше инлайн.

**Работы (исторические — серверный вариант, SUPERSEDED 2026-12-18):**

- [ ] Миграция `000N_legacy_profile_backfill.sql`: для `progress/history/watchlist/favorites/ratings/lists/listItems/prefs` с `profile_id IS NULL` → присвоить первый личный профиль аккаунта (при отсутствии — создать «Мой профиль», adult); `FAMILY_PROFILE_ID` НЕ используется как владелец данных.
- [ ] Идемпотентность: повторный запуск не меняет данные (условие: обрабатываются только NULL-строки).
- [ ] Rollback: down-миграция не оставляет NOT NULL-нарушений (возврат в legacy-состояние или явный fail — по legacy-схеме).
- [ ] Тест before/after: количество записей совпадает; семейный экран не содержит собственных строк; повторный запуск идемпотентен.

**Run:** `go test ./internal/userdata` → PASS.

---

## Task 4.8: QR pairing (backend)

**Цель:** полный backend-контракт `/v1/pairing/*` + devices (spec строки 577–651, ADR-021; мастер-план 4.8).

**Current state:** таблицы `devices`/`device_tokens`/`device_pairings` готовы (включая `poll_secret_hash`, grace-колонки, partial unique index на pending-коды); сервисов и хендлеров нет; IP-rate-limit нет (существующий `PushLimiter` — per-account).

**Работы:**

- [x] `POST /v1/pairing/start` (без сессии, rate limit ПО IP — новый limiter по аналогии с `PushLimiter`, ключ — remote IP; зафиксировать доверие к X-Forwarded-For или брать RemoteAddr — решение по deploy-схеме): создаёт `pairingId` (uuid v4, CSPRNG), `userCode` (6–8 цифр, генерируется CSPRNG; энтропия ~20–27 бит — низкая по замыслу короткого кода, компенсируется rate limit/quarantine/TTL; требование ≥256 бит к коду НЕ применяется), `pollSecret` (CSPRNG ≥256 бит — docs-гейт 03a77a7 относится именно к нему; в БД — только хэш `poll_secret_hash`; plaintext возвращается один раз в ответе start), TTL 2–5 мин; ответ `{ pairingId, userCode, pollSecret, expiresAt, qrPayload }`; `qrPayload = omp://pair?v=1&id=<pairingId>&code=<userCode>&api=<host>` — БЕЗ секретов. — выполнено: f05abf8 (IPLimiter 5/min/IP, ключ RemoteAddr, XFF не доверяется — решение владельца 2026-12-18) + 24bfa87 (PairingService.Start + миграция 0007) + 1fd12fa (HTTP-роут POST /v1/pairing/start; gap-fix — роут не был назначен ни одной задаче декомпозиции плана); финальные значения (spec правило 1): userCode 8 цифр CSPRNG, pollSecret 32 байта (в БД только SHA-256 hex, plaintext один раз в ответе), TTL 300s; qrPayload БЕЗ секретов, api= из запроса (r.TLS+r.Host; за TLS-прокси origin-сверка клиента отклоняет fail-closed до deploy-конфига public origin)
- [x] Quarantine кодов (spec правило 1): код освобождается при выходе пейринга из pending и не назначается заново до cooldown ≥ max TTL + запас (рекомендация: 15 мин); не более одного pending на код (partial unique index уже есть); bounded reuse сохраняет preview→pairingId биндинг. — выполнено: 24bfa87 (код освобождается при выходе из pending; code_quarantined_until = 900s ≥ max TTL + запас; partial unique index на pending-коды — инвариант concurrency покрыт тестом; CSPRNG-коллизии недетерминированны → retry-цикл Start покрыт code-review, тесты пинят availability-gate codeQuarantined + unique index)
- [x] `GET /v1/pairing/{pairingId}` (TV polling, заголовок `X-Pairing-Secret`): без секрета или с неверным → 404 БЕЗ раскрытия существования пейринга (CWE-287 гейт); состояния `pending|approved|expired|cancelled`; при approved — device token (одноразовая выдача), accountId, profileId, sourceUrl; grace-период (рекомендация 60 с) после approved — секрет ещё валиден для доставки токена, затем 404. — выполнено: 06173c2 (заголовок X-Pairing-Secret, constant-time сравнение; без секрета/неверный/после grace → 404 pairing_not_found БЕЗ раскрытия существования (CWE-287); malformed pairingId → 404 до DB; approved → одноразовая выдача device token + accountId/profileId/sourceUrl; grace 60s; expired → статус expired без токена)
- [x] `GET /v1/pairing/preview?userCode=|pairingId=` (авторизован, rate limit): данные pending-пейринга без секретов; неверный/истёкший код → rejected с кодом. — выполнено: 95610eb (session-only, 10/min/IP; preview НЕ account-scoped — код/id = capability; lookup по userCode фильтрует status='pending'; неверный/не-pending/истёкший код → 200 {"status":"rejected","code":"pairing_code_invalid"|"pairing_not_pending"})
- [x] `POST /v1/pairing/approve` (авторизован): body `{ pairingId, profileId, sourceUrl? }`; approve по голому userCode НЕ принимается (preview-биндинг, CodeRabbit PR #8 round 2); проверка TTL/статуса/принадлежности профиля аккаунту; `sourceUrl` — SSRF-валидация (только http/https; локальные адреса — LAN-кандидат; `file:`/`javascript:` → rejected); привязка `deviceId`; повторный approve → `pairing_not_pending`; истёкший код → `pairing_expired`. — выполнено: 95610eb (preview-биндинг по pairingId; проверка TTL/статуса/принадлежности профиля аккаунту (deleted=false; FamilyProfileID-sentinel отклоняется ownership-проверкой); SSRF-валидация sourceUrl → 422 pairing_source_url_invalid; чужой профиль → 422 pairing_profile_invalid; повторный approve → 409 pairing_not_pending; истёкший → 410 pairing_expired (read-only — переход делает Poll/Cancel); body pointer-decode + trailing-object check + 4 KiB)
- [x] `POST /v1/pairing/{pairingId}/cancel` (TV или телефон — гейт по секрету/сессии); `GET /v1/devices`; `DELETE /v1/devices/{deviceId}` — отзыв инвалидирует device token (`status='revoked'`, `revoked_at`) и сессии этого устройства. — выполнено: 96e6252 (cancel: TV по poll secret (constant-time) или сессия — гейт актора; отмена только status='pending', иначе 409 pairing_not_pending; GET /v1/devices session-only; DELETE /v1/devices/{deviceId}: токен revoked + revoked_at, сессии устройства отзываются (SessionStore.RevokeDeviceSessions), идемпотентно; коды device_not_found/device_forbidden)
- [ ] Device token: отдельный от refresh token пользователя, ограниченный sync-скоуп, revocable; хранение `token_hash` (+ `token_enc` по существующей схеме); проверка при запросах sync (интеграция с `SessionStore`/auth — **решение владельца п.6 — RESOLVED 2026-12-18**: sync-подмножество + self-revocation — только push/pull/bootstrap/state/events + consent (`POST /v1/sync/consent` строго в рамках привязки токена: свой profileId + свой deviceId — путь восстановления writes на TV после семейной видимости, правило 15; решение владельца 2026-12-18, Greptile PR #60 P2); profileId-привязка серверно фиксируется при approve; НЕ валиден для wipe, pairing preview/approve и управления чужими устройствами; логаут TV — self-revocation своего устройства, механизм — деталь реализации этой задачи).
- [x] Аудит привязки/отзыва (правило 6): события в `deletion_audit`-подобную таблицу или отдельную `pairing_audit`; `pairingId`/`userCode` НЕ логируются в связке с accountId. — выполнено: ceb5131 (spec правило 6: отдельная audit-таблица НЕ вводится — строки device_pairings/device_tokens уже фиксируют каждый факт привязки/отзыва; append-only поток событий — при необходимости отдельная задача; log-hygiene: production-код userdata не логирует ничего (slog только в test-guard), pairingId/userCode не логируются в связке с accountId)
- [x] Состояние только в PG (переживает рестарт backend — polling с тем же секретом после рестарта работает до grace-истечения): in-memory-кэшей состояния пейринга не допускать. — выполнено: 24bfa87 + 06173c2 (in-memory-кэшей состояния нет — всё в PG; TestPairingStateSurvivesRestart: пересоздание сервиса поверх той же БД принимает тот же секрет; неверный секрет после рестарта → 404)
- [x] TLS-гейт (CWE-319): токены/секреты только по TLS — на уровне deploy-конфига; в backend — зафиксировать в spec, что backend не терминирует TLS сам (reverse proxy), и клиентские правила пересылки creds на редиректах. — выполнено: ceb5131 (spec правило 7 + развёрнутая заметка: backend сам TLS не терминирует — TLS завершается на reverse proxy (deploy-конфиг); клиентское правило на редиректах: creds (Bearer, pollSecret/X-Pairing-Secret) не пересылаются при HTTPS-to-HTTP downgrade; существующий текст правила сохранён)
- [x] Spec: все новые коды (`pairing_expired`, `pairing_not_pending`, rejected-коды preview) + финальные значения TTL/grace/quarantine в контракт `/v1/pairing/*`. — выполнено: ceb5131 (spec правило 11: полный список wire-кодов — lowercase snake для HTTP {"error":...}, SCREAMING только per-op push-reject (PROFILE_SCOPE_MISMATCH); финальные значения TTL 300s/grace 60s/quarantine 900s/8 цифр/32 байта в правилах 1 и 5; POST /v1/sync/consent в scope device token, эндпоинт — follow-up вне объёма 4.8)

**Тесты (мастер-план 4.8 + spec):** QR без секретов; polling без секрета и с неверным секретом → 404; polling с валидным секретом в expired → статус expired без токена; device token идемпотентен (два polling после approved → один токен); после grace → 404; повторный approve → `pairing_not_pending`; истёкший код → `pairing_expired`; чужой `profileId` → rejected; `sourceUrl` с `file:`/`javascript:` → rejected; device token ≠ refresh token; после approve TV получает токен и bootstrap; после revoke → 401; состояние переживает рестарт (тест: пересоздание service-объекта поверх той же БД).

**Риски:** самый большой объём из пяти; security-критичен (CWE-гейты); rate limit по IP требует knowledge о deploy-схеме (proxy/without) — уточнить у владельца до реализации.

**Run:** `go test ./internal/userdata` → PASS.

---

## Открытые решения (владелец) — до/во время реализации

1. **4.4 `sync_seq` после wipe:** сброс в 0 + `cursorReset` в ответе (рекомендация) vs сохранение seq. — RESOLVED (принята рекомендация): `WipeResult.CursorReset` в ответе DELETE, клиент после 200 делает полный bootstrap; дополнено wipe_generation (ADR-029, PR #47) — инкрементальный pull не ре-доставляет пост-вайп состояние (spec).
2. **4.4 объём durable-аудита:** только DELETE-путь vs единый путь push+delete (рекомендация: единый — иначе residual gap остаётся у push). — RESOLVED (принята рекомендация): единый путь push+delete — in-transaction deletion audit sink (privacy.go, privacy_test.go; коммит cdb0008).
3. **4.5 allowlist `maturityRating` — RESOLVED (решение владельца, 2026-12-16):** allowlist `0+`/`6+`/`12+`/`16+`/`18+`; NULL/отсутствие поля = без ограничений; пустая строка отклоняется. Зафиксировано в spec (`docs/knowledge/06-Backend/User Data and Sync.md`, коммит e06792a) и реализовано (коммит 2428adf).
4. **4.6 allowlist `category`:** аналогично — из клиентской модели TorrServer. — RESOLVED: allowlist отсутствует — `category` свободная строка без NUL (клиентская модель TorrServer не несёт category enumeration); зафиксировано в spec (решение владельца).
5. **4.7 legacy-схема:** владелец должен предоставить/подтвердить формат legacy-дампа до реализации. — RESOLVED (решение владельца, 2026-12-18): реального legacy-источника нет (backend не в production; 0002+ `profile_id NOT NULL`) → 4.7 отложена до реального cutover/источника; при появлении источника — миграция клиентски (ADR-030 принцип 5), серверный backfill-вариант SUPERSEDED; дамп-схема — по контракту из 7 пунктов (см. Task 4.7 «Статус»).
6. **4.8 device token vs сессия:** полный паритет с user-сессией или sync-подмножество эндпоинтов. — RESOLVED (решение владельца, 2026-12-18): sync-подмножество + self-revocation — device token аутентифицирует только push/pull/bootstrap/state/events + consent (`POST /v1/sync/consent` строго в рамках привязки токена: свой profileId + свой deviceId — путь восстановления writes на TV после семейной видимости, правило 15; решение владельца 2026-12-18, Greptile PR #60 P2); profileId-привязка серверно фиксируется при approve (клиент не выбирает профиль; смена профиля на TV = ре-пейринг); НЕ валиден для wipe (`DELETE /v1/userdata`), pairing preview/approve и управления чужими устройствами; логаут TV — self-revocation своего устройства (`DELETE /v1/devices/{self}` или отдельный endpoint — деталь реализации 4.8). Полный паритет отклонён (украденный токен TV позволил бы стереть данные аккаунта). Зафиксировано в spec («Контракт `/v1/pairing/*`», правило 3).
7. **Gap `/v1/sync/state`:** endpoint есть в spec-контракте, не реализован — включить в 4.4 или отдельный микротаск. — RESOLVED: `GET /v1/sync/state` реализован отдельным follow-up после PR #48 (handler.go handleSyncState, handler_test.go).
8. **4.4 devices при wipe:** удалять device-сущности вместе с данными (рекомендация: НЕТ — wipe данных ≠ отзыв устройств). — RESOLVED (принята рекомендация): device-сущности НЕ удаляются при wipe (privacy.go «owner decision», spec).
9. **4.6 base32 infohash:** декодировать ли base32-вход (32 символа, RFC4648) → hex на сервере, или требовать канонический hex от клиента (мастер-план упоминает «hex/base32», spec rule 7 — канонический ключ). Рекомендация: канонический hex от клиента; сервер принимает нижний регистр hex + нормализует upper-case (единая каноническая форма, одна точка доверия). — RESOLVED (принята рекомендация): сервер base32 НЕ принимает — 32-символьный base32-ключ отклоняется (ENTITY_UNKNOWN); клиент конвертирует base32→hex до push (sync.go, spec rule 7).

## Реестр follow-up (задача 4.5, 2026-12-16)

Ветка `feat/phase4-task-4.5-profile-validation` (от `d9393fb`/origin/main): план-документ 8fcdf84 + коммиты задач 1–6 (2428adf..e06792a) + коммит трекера (этот) — всё локально; push/PR — только по явному разрешению владельца.

### OPEN

1. **Wire-экспорт маркера каскада (readOnlyFields):** колонка `cascade_deleted_by` пишется каскадным SQL, но НЕ рендерится в wire (механизм readOnlyFields: select+render при pull/bootstrap; generic upsert маркер НЕ пишет). Колонка-маркер существует с миграции 0005 (коммит 90c9062). Серверный revival-каскад сам закрыт — см. CLOSED ниже.
2. **Частичный update (pre-existing, latent):** update-операция, опускающая NOT NULL-поля кроме name/kind, может обнулить `familyVisible`/`createdAt` через generic upsert; операция, опускающая name/kind, откатывает батч на NOT NULL-нарушении. Разосланные клиенты всегда шлют полные профили; per-op reject на отсутствующие поля решён ТОЛЬКО для CREATE (решение владельца 4b, 2026-12-16).
3. **Коллизия имени «Мой профиль» до первого bootstrap:** клиент, создавший «Мой профиль» локально ДО своего первого bootstrap, может столкнуться с серверно созданным профилем (`PROFILE_NAME_TAKEN` при push); требуется клиентская реконсиляция имени при bootstrap (см. ADR-030 «Offline-First Identity Model», approved 2026-12-16).

### CLOSED (решено в рамках задачи 4.5)

1. **Revival-limit edge — ЗАКРЫТО (коммит 4cf6be0).** Формулировка брифа «на revival НЕ распространяется; нужно решение владельца» УСТАРЕЛА: контроллер распорядился исправить это в задаче 2. Проверка лимита теперь выполняется для каждой операции, делающей профиль живым (`!st.hasRow || st.deleted` — create AND revive); revive при достижении лимита отклоняется с `PROFILE_LIMIT`; закреплено тестом `TestProfileReviveLimit` (обе ветки). Это закрытый пункт в рамках 4.5, а не открытое решение владельца.
2. **Revival-каскад (правило 16) — ЗАКРЫТО (раунд ревью PR #51).** Реализован серверный каскад: `cascadeRestoreMarkedRows`/`cascadeRestoreRows` (sync.go) в той же транзакции, что и revival, воскрешают ровно те tombstone-записи, что помечены `cascade_deleted_by=<profileId>`, с новыми seq и снятым маркером; более ранние индивидуальные удаления (без маркера) остаются удалёнными; progress/history не трогаются (физически вычищены — privacy-исключение правила 16). Хук гейтится `op.Revive` (НЕ `isDelete`), replay недостижим (кэш sync_ops). Одновременно исправлен Greptile P1: list_id профиля собираются независимо от `deleted` списка, поэтому items ранее удалённых списков тоже попадают под каскад удаления. Тесты: `TestProfileRevivalCascadeRestoresMarkedRows`, `TestProfileDeleteCascadeCoversItemsOfEarlierDeletedLists`. Wire-экспорт маркера остаётся OPEN (пункт 1 выше).

### Решения контроллера при реализации (изменили буквальный текст плана — к сведению владельца)

- **Решение A (задача 2):** backstop PostgreSQL-23505 → `PROFILE_NAME_TAKEN` из мастер-плана НЕ реализован — признан недостижимым мёртвым кодом: PostgreSQL прерывает всю транзакцию при любой ошибке, поэтому 23505 не может стать переживающим per-op reject без SAVEPOINT. Намерение плана («гонка имён не роняет батч») структурно гарантировано per-account advisory lock + app-проверкой уникальности через `lower()` самого PostgreSQL в той же транзакции; `profiles_name_unique` остаётся финальным арбитром уровня БД, и его нарушение проявится как честная ошибка батча. Spec (коммит e06792a) использует эту формулировку.
- **Решение B (задача 2, review):** проверка лимита из плана (create-only) расширена на create+revive — ревьюер нашёл bypass через revive; контроллер распорядился исправить сразу, а не откладывать: инвариант «до 8 живых профилей на аккаунт» — утверждённый scope задачи 4.5 (`PROFILE_LIMIT` считает живые профили).

### Заметка видимости (задача 5, коммит 0078b36)

- После wipe bootstrap теперь возвращает свежий «Мой профиль» (cursor 1) вместо пустого snapshot — намеренное поведение по плану (безусловная гарантия первого личного профиля), закреплено тестами.

### Заметка видимости (final review, 2026-12-16)

- Гонка «wipe <-> bootstrap»: параллельный DELETE /v1/userdata (task 4.4), закоммиченный между EnsureFirstProfile и snapshot-транзакцией bootstrap, может на один ответ вернуть пустой snapshot. Self-healing: wipe поднимает generation и сбрасывает cursor -> клиент переходит в FULL_RESYNC и повторяет bootstrap, где гарантия выполняется. Окно — миллисекунды и требует параллельных операций на разных устройствах; действий не требует.

## Реестр follow-up (задача 4.6, раунд ревью PR #52, 2026-12-16)

Ветка `feat/phase4-task-4.6-torrents-duplicates`: батч-фикс review-findings (Greptile G1-G3, CodeRabbit CR2-CR8) — TDD (RED→GREEN), детали в тредах PR #52 и в commit-сообщении батча.

### OPEN

1. **FK-гейт (links без родителя):** link-op для несуществующего родителя-торрента роняет весь батч FK-нарушением (pre-existing поведение миграции 0002). Раунд PR #52 (CR4) гейтит только tombstone-родителя; отсутствие родителя намеренно НЕ гейтится — per-op reject требует решения по семантике ошибки (ENTITY_UNKNOWN vs обрыв батча).
2. **Idempotent link-delete over tombstone:** удаление уже tombstone-нутой связи отклоняется TOMBSTONED вместо идемпотентного применения — тот же класс вопросов, что и для tombstone-профилей; нужно решение владельца по единой семантике.
3. **Точность float64 (CR6) — ОТЛОЖЕНО (решение владельца, 2026-12-16):** декодер парсит все wire-числа как float64 — большие целые теряют точность (pre-existing для всех сущностей, предшествовало 4.6). Полный фикс (json.Number через весь decoder) — изменение wire-контракта всех сущностей → высокий риск; владелец подтвердил отложение. 4.6 защищена исключающими границами column-диапазонов (см. CLOSED 1).
4. **Uppercase infohash в БД (CR1) — РЕШЕНО миграцией 0006 (решение владельца, 2026-12-16):** сервер до 4.6 принимал произвольные строковые ключи (включая верхний регистр); после нормализации такие строки перестают соответствовать каноническому ключу. Клиент всегда шлёт lowercase (normalizeInfohash, задача 2.6), поэтому строки могли появиться только от pre-4.6 сервера / прямого API. Миграция `0006_canonical_infohash.sql`: lower-case всех хэшей + детерминированный merge дублей (survivor — канонический lowercase, иначе минимальный seq; связи консолидируются per-identity с сохранением preferred/live; связи под tombstone-родителем tombstone-атся; FK drop/re-add). Тест: `TestMigration0006CanonicalizesInfohash` (seed аномалий + re-apply миграции + post-merge push). Ограничение (задокументировано в файле миграции, уточнено в раунде 2): merge не поднимает seq и не трогает wipe_generation/retained_seq — штатный pull не ре-доставляет состояние и НЕ запускает reconcile; конвергенция только при следующем bootstrap или FULL_RESYNC (сам FULL_RESYNC возникает лишь при потере курсора или несовпадении generation). Принудительный прогон затронутых аккаунтов через bootstrap (например, bump wipe_generation) — открытое rollout-решение владельца, в 4.6 не реализовано.

### CLOSED (исправлено в раунде ревью PR #52)

1. **Границы чисел (Greptile G1/G2, CR7):** `validWholeNonNeg(v, bound)` с исключающей верхней границей: sizeBytes < 2^63 (float64(math.MaxInt64) == ровно 2^63), fileIndex < 2^31 (принимает 2147483647) — per-op reject вместо падения батча на CHECK-ограничении PostgreSQL. Тест: `TestTorrentOutOfRangeNumbersRejectedPerOp` (mixed-batch).
2. **Notice при conflict-raise (Greptile G3, CR3):** внутренний маркер `PushResultItem.dataChanged` (unexported, wire-контракт не меняется) ставится при RowsAffected > 0 переворота флага; предикат `anyApplied` расширен (`applied || dataChanged`) — `userdata.changed` публикуется один раз, повторный конфликт молчит. Тесты: `TestTorrentConflictRaiseDataChanged`, `TestPushTorrentConflictRaisePublishesChangedOnce`.
3. **Server-owned флаг (CR2):** insert всегда начинает с false (клиентское значение игнорируется), merge не затирает поднятый сервером флаг копией клиента, revive сбрасывает флаг. Тест: `TestTorrentMetadataConflictFlagServerOwned` (+ существующий revive-тест в `TestTorrentMetadataMismatchConflict`).
4. **Parent-liveness (CR4):** non-delete link-op с tombstone-родителем отклоняется TOMBSTONED в той же транзакции (без воскрешения связи и без запуска preferred-демotion); revive связи под мёртвым родителем отклоняется. Тест: `TestTorrentLinkUnderTombstonedParentRejected`.
5. **NUL в строках (CR5):** title/category с NUL отклоняются до записи (PostgreSQL text не хранит NUL — запись уронила бы весь батч). Тест: `TestTorrentNulStringsRejectedPerOp`.
6. **Формулировка в spec (CR8):** «op повторяется после подтверждения в UI» заменено фактическим потоком: клиент при conflict применяет серверную строку с флагом metadataConflict и ack-ит op (pushQueue.ts); в outbox остаются только userSaved-op'ы (правило 16).

### CLOSED (раунд 2 ревью PR #52, 2026-12-17)

7. **Живые связи под ОДИНОЧНЫМ удалённым торрентом (раунд 2):** шаг 4 миграции 0006 ограничен `HAVING count(*) > 1`, поэтому solo-удалённый торрент сохранял живые связи (базовый upsert не имел ни parent-check, ни cascade;跨-device порядок «link write поставлен в очередь до delete, отправлен после» — живая связь под мёртвым родителем, bootstrap доставлял её как живую). Фикс — шаг 6b: tombstone ВСЕХ живых связей под удалённым родителем после rename хэшей и до re-add FK (join по lowercase-ключу, no-op для уже обработанных). Тест: `TestMigration0006TombstonesLinksUnderSingletonDeletedTorrent` (solo deleted + live control).
8. **Валидация полей delete-op'ов (раунд 2, follow-up'ы к CR5/CR7):** upsert пишет значения полей даже для tombstone-записи, поэтому delete с NUL title/category, отсутствующим title, отрицательным/внедиапазонным sizeBytes/fileIndex ронял ВЕСЬ батч (SQLSTATE 22021 / 22003 / NOT NULL / CHECK) вместо per-op reject. Валидаторы теперь выполняются для всех torrent/torrentMediaLinks op'ов ВКЛЮЧАЯ delete (merge-check остаётся только для non-delete); гейт снят (`!isDelete` убран), комментарий и доки обновлены; клиент всегда шлёт полную tombstone-запись — валидный delete не затронут (проверено тестом). Тест: `TestTorrentDeleteOpsValidateFieldsPerOp` (mixed-batch: 5 видов битых delete + валидный delete).
9. **Честная формулировка конвергенции (раунд 2):** spec и header миграции 0006: штатный pull НЕ запускает reconcile (FULL_RESYNC_REQUIRED — только cursor < retained_seq / > last_seq / generation mismatch); устройства, уже стоящие на last_seq, не сходятся автоматически; конвергенция только при следующем bootstrap или FULL_RESYNC. Принуждение затронутых аккаунтов через bootstrap (bump wipe_generation) — открытое rollout-решение владельца, самостоятельно НЕ делалось.
10. **Порядок применения миграции при деплое (раунд 2):** в репозитории нет автоматического рантайма миграций (проверено: нет goose/migrate/embed, нет deploy-скриптов; тест-харнесс применяет `backend/migrations` по сортировке имён). В header миграции зафиксировано: применять после остановки pre-4.6 сервера и до запуска 4.6-бинарника (иначе pre-4.6 сервер запишет новые неканонические ключи после репейра). PR несёт 0006 вместе с логикой 4.6 — отдельного окна рассинхрона в рамках одного развёртывания нет.

## Реестр отклонений

- Argon2-библиотека НЕ добавляется: сервер проверяет только формат `pinHash` (PHC-строка), вычисление/сверка — на клиенте. Обоснование: Dependency Control + Repository-First.
- IP-rate-limit: собственной зависимости не требуется — переиспользуется паттерн фиксированного окна `PushLimiter` с ключом IP.
- «Агрегаты биллинга» из мастер-плана 4.4: в схеме 0002 таблиц биллинга нет (проверено) — исключение формулируется как «wipe трогает только таблицы схемы userdata»; будущие billing-таблицы вне wipe.