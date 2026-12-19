---
type: adr
status: approved
tags: [adr, security, userdata, pairing]
---

# ADR-031: Device Token Authority и жизненный цикл профиля

## Status

**Утверждён владельцем 2026-12-18** (Entwurf 2026-12-18; builder check
Entwurfa 2026-12-18 — единственный вопрос закрыт решением owner до
утверждения).

Триггер: architecture findings 1–2 (Major) CodeRabbit review 6409533465 в
PR #61 (QR pairing backend, merge `41c851c`); решение владельца 2026-12-18
«Follow-up + ADR, merge now». Модель решения выбрана владельцем 2026-12-18:
**вариант B (fail-closed liveness-гейт записей) + только гейт записей
(чтение не трогаем) + оформление новым ADR-031**. Builder check Entwurfa
(2026-12-18): единственный вопрос — intra-batch окно (delete-op + запись
под тем же UUID в одном батче); решён владельцем «закрыть окно» →
инвалидация вердикта в D1.

Связи: amend'ит не меняет решения D1–D7 ADR-030 и не противоречит ADR-021;
опирается на ADR-017 (tombstones, revival, epoch), ADR-029 (wipe_generation),
ADR-030 D3/D5/D7 (жизненный цикл Device UUID, верификация deviceId,
безопасность); security-основа — `08-Security/Security Principles.md`
(«Проверять entitlement на Backend», не доверять данным клиента).

Реализация — отдельная задача (backend-фаза этого ADR; клиентская часть
сливается с фазой клиентской обвязки pairing/device-token, см.
«Implementation / Migration»). До реализации действует текущее поведение
backend/main (PR #61).

## Context

### Что есть сейчас (верифицировано по коду 2026-12-18, merge `41c851c`)

1. **Привязка device-token к профилю** (задача 4.8, решение owner п.6):
   `Approve` привязывает токен к одному выбранному живому профилю;
   `devices.profile_id` хранит привязку; `device_tokens.status` —
   active/revoked.
2. **Аутентификация:** `DeviceRegistry.VerifyToken` (devices.go:219-250)
   проверяет только `device_tokens.status='active'` и существование device —
   liveness привязанного профиля НЕ проверяется.
3. **Гейты записи** (sync.go): device-scope gate (строки ~1307-1310) сравнивает
   UUID владельца op'а с привязкой (`owner != scope.profileID` →
   `PROFILE_SCOPE_MISMATCH`); stored-owner gate для `lists`/`listItems`
   (~1323-1349) сверяет хранящегося владельца строки. Оба гейта сравнивают
   UUID, но не проверяют, жив ли профиль-владелец.
4. **Жизненный цикл профиля:** удаление = tombstone (`deleted=true`) + каскад
   по owned-строкам (миграция 0005) + bump `data_epoch`; revival tombstone-профиля
   легален (ADR-017, `STALE_REVIVAL`-контроль). Privacy wipe (ADR-029, задача
   4.4) = жёсткий `DELETE` всех account-scoped строк, включая `profiles`
   (privacy.go:35-50); device-сущности при wipe НЕ трогаются (решение owner
   4.4: «data wipe ≠ device revocation»); bump `wipe_generation`, stale
   generation → `FULL_RESYNC_REQUIRED`.
5. **Epoch-гейт (rule 16)** блокирует op'и со старым epoch профиля
   (`PROFILE_DATA_STALE_EPOCH`), но только относительно текущей генерации:
   свежие op'ы с текущим epoch проходят.

### Подтверждённые щели (architecture findings 1–2, Major)

**Finding 1 (удаление профиля).** Удаление профиля не прекращает
profile-specific write authority привязанных устройств: `Approve` проверяет
живой профиль только под pairing-локами (удаление может закоммититься между
проверкой и выдачей credentials — TOCTOU); после удаления `VerifyToken`
продолжает аутентифицировать активный токен, а push сравнивает UUID
привязки, а не её живость. Epoch блокирует старые progress/history op'и, но
не свежие записи текущего epoch; TOMBSTONED блокирует запись в саму
tombstone-строку, но НОВЫЕ строки под UUID мёртвого профиля (новый список,
profile-entity op) применяются в штатном порядке.

**Finding 2 (wipe).** После account wipe строки профилей удалены жёстко, но
device-token остаётся активным (решение 4.4). Generation-гейт корректно
отклоняет pre-wipe батчи, однако НЕ пере-авторизует профиль: изучив текущий
generation, то же устройство может создать профиль под стёртым UUID — push
проверяет равенство UUID и прогоняет обычную profile-create валидацию.
Результат: ранее спаренное устройство заново наполняет стёртое состояние
профиля без нового approval. На merge-base этот путь требовал account-сессии.

Обе щели — регресс относительно session-only пути: device-token даёт
привязанному устройству удалённого/стёртого профиля независимую authority на
записи, которой у session-клиентов нет.

## Decision Drivers

1. Security Principles: «Проверять entitlement на Backend»; не доверять
   данным клиента; fail-closed (правила репозитория, security-first).
2. Revival профиля легален (ADR-017) — решение не должно ломать легальные
   сценарии восстановления данных.
3. Решение owner 4.4: data wipe ≠ device revocation — authority-модель не
   должна молча отменять это решение.
4. Нет тихого бесконечного ожидания (аналог ADR-030 D6.2b): hold-состояние
   должно быть видимым пользователю и эскалироваться.
5. Backend не в production; клиентских device-token потребителей ещё нет
   (обвязка pairing — отдельная фаза) — совместимость со «старыми клиентами»
   не является ограничением (см. Rollout).

## Considered Options

### Модель authority

- **A. Ревокация при удалении профиля.** Tombstone профиля отзывает все
  токены, привязанные к нему (устройство получает 401, нужен ре-пейринг).
  Отклонено: (1) после revival профиля (легальный сценарий ADR-017)
  устройство остаётся мёртвым до повторного ре-пейринга; (2) TOCTOU-гонку
  (удаление между проверкой и выдачей в `Approve`) пришлось бы закрывать
  локировкой строки профиля в `Approve`; (3) finding 2 (wipe) не закрыт —
  wipe не делает tombstone, и без пересмотра решения 4.4 («device
  revocation — отдельный поток») щель остаётся.
- **B. Fail-closed liveness-гейт записей (ВЫБРАНО владельцем 2026-12-18).**
  Гейт записей дополнительно требует: привязанный профиль жив (строка
  `profiles` существует && `deleted=false`); иначе per-op reject hold-кодом.
  Один механизм закрывает оба findings; revival автоматически оживляет
  устройство; гонка `Approve` не требует локов (см. D6); недеструктивно;
  решение 4.4 не затрагивается.
- **B-401. 401 на уровне `VerifyToken`** (мёртвый привязанный профиль →
  токен сразу не проходит аутентификацию). Отклонено владельцем (2026-12-18:
  «только гейт записей»): устройство не может даже подтянуть состояние
  (pull/bootstrap) и понять причину; выше риск «немотивированного 401» в
  клиенте.
- **B-all. Гейт на все записи device-token**, включая account-scoped
  (`torrents`, `torrentMediaLinks`). Отклонено для текущего решения:
  account-scoped сущности намеренно выведены за пределы profile-scope
  (решение owner п.6, задача 4.8); findings их не касаются; сужение —
  отдельный продуктовый вопрос (follow-up).
- **Схема-альтернативы (FK/триггеры).** Неприменимы: tombstone — не `DELETE`
  (FK не выражает «профиль жив»); wipe удаляет строки жёстко, но и FK не
  запрещает вставку новой строки `lists`/`profiles` без живой материализации
  владельца; epoch-гейт в одиночку не закрывает щель (свежий epoch проходит).

## Decision

### D1. Liveness-гейт (device-token, per-op)

Для push-запросов, аутентифицированных device-token с привязкой
(`scope.profileID != uuid.Nil`), сервер один раз на запрос проверяет
живость привязанного профиля:

```sql
SELECT deleted FROM profiles WHERE account_id = $1 AND profile_id = $2
```

Строка отсутствует (wipe) ИЛИ `deleted=true` (удаление) → привязка НЕ жива
(`bindingLive = false`).

**Intra-batch инвалидация (builder check Q1; решение owner 2026-12-18:
«закрыть окно»).** Вердикт вычисляется один раз на запрос (после
`lockAccount`), но НЕ неизменен: если в том же батче применён delete-op
привязанного профиля (entity `profile`, owner = привязка), `commitOp`
переводит вердикт в «мертва» для оставшихся op'ов батча (mutable
per-request состояние; дополнительный запрос не нужен — сам коммит удаления
есть сигнал). Без flip'а батч вида [delete-op привязанного профиля +
write-op под тем же UUID] применил бы запись после коммита tombstone;
такая строка не имеет маркера `cascade_deleted_by` и утекла бы в профиль
при последующем revival (revival восстанавливает только размеченные строки
— `cascadeRestoreMarkedRows`).

Гейт применяется **там же, где уже вердикт device-scope гейта**:
profile-scoped сущности (гейт submitted-owner, sync.go ~1307) и
stored-owner гейт `lists`/`listItems` (~1323). При `bindingLive = false`
любой op, попадающий в эти вердикты, отклоняется кодом
**`DEVICE_PROFILE_NOT_LIVE`** (новый per-op reject code; SCREAMING, как
все коды синхронного контракта).

Порядок проверок: liveness-гейт выполняется ДО сравнения владельца
(submitted/stored), ДО epoch-гейта (rule 16) и ДО rule 2 (идемпотентность
кэша) — мёртвая привязка есть более фундаментальный отказ, чем
рассогласование скоупа или устаревший epoch; replay уже применённого до
смерти op'а после смерти привязки тоже получает hold-код (консервативно,
fail-closed; данные при этом уже tombstoned/удалены каскадом — утечки нет).

### D2. Hold-семантика

`DEVICE_PROFILE_NOT_LIVE` — **hold-код** (семантика `DEVICE_UNKNOWN` /
`STALE_EPOCH` / `consent`): op НЕ удаляется из outbox, НЕ acknowledge'ится,
plain-rejection путь клиента (drop с reason-логом) к нему НЕприменим. Op
остаётся в очереди до разрешения (D3). Изменение wire-контракта
аддитивно: новый код в per-op результате существующей push-схемы.

### D3. Видимый статус и разрешение

Тихого бесконечного hold'а нет (аналог ADR-030 D6.2b): при первом
`DEVICE_PROFILE_NOT_LIVE` клиент переводит op'ы в пользовательский статус
(канал вида `awaitingEpoch`) и показывает эскалацию: «привязанный профиль
удалён — требуется ре-пейринг». Пуш-повторы продолжаются (revival может
произойти в любой момент), но состояние видно пользователю.

Пути разрешения:
1. **Revival профиля** (тombstone → live, ADR-017) — гейт проходит
   автоматически. Revival снимает ТОЛЬКО liveness-hold: остальные правила
   синхронизации продолжают действовать. Hold'нутые progress/history op'ы
   несут epoch до смерти, а удаление уже инкрементнуло `data_epoch`
   (revival его не сбрасывает), поэтому они будут отклонены с
   `PROFILE_DATA_STALE_EPOCH`, пока клиент не обновит epoch (правило 16).
2. **Ре-пейринг** устройства на живой профиль (поток 4.8: `Approve`
   привязывает новый живой профиль и выдаёт НОВУЮ пару device + token.
   Старое устройство/токен `Approve` НЕ отзывает: `VerifyToken` продолжает
   принимать его, пока он не отозван через `DELETE /v1/devices` (путь 3).
   Ротация токена при повторной регистрации (ADR-030 D3.4) в текущем
   pairing-потоке не реализована — future work.
3. **Отзыв устройства** (`DELETE /v1/devices`) — токен умирает; политика
   outbox после отзыва — клиентская (device удалён, op'и не применимы).

Для wipe-случая путь 2 единественный (строка профиля удалена жёстко,
revival невозможен): устройство ре-пейрится на новый профиль, который
владелец создаёт клиентски (ADR-030 D2 — client-only creation).

### D4. Чтение не меняется

`VerifyToken` НЕ проверяет liveness (решение owner 2026-12-18: «только гейт
записей»). Pull/bootstrap/preview работают как прежде: устройство может
увидеть состояние аккаунта и получить код-причину. Liveness профиля —
исключительно условие записи.

### D5. Границы применения

- **Session-аутентификация** (`scope == nil`) не затрагивается: для
  session-клиентов действуют существующие tombstone/epoch/revival-правила.
- **Непривязанный device** (`scope.profileID == uuid.Nil`): поведение без
  изменений — fail-closed на profile-scoped op'ах
  (`PROFILE_SCOPE_MISMATCH`), account-scoped проходят (решение п.6, 4.8).
  Liveness-гейт непривязанного устройства не применим (нечего проверять).
- **Account-scoped сущности** (`torrents`, `torrentMediaLinks`) остаются вне
  гейта (см. Considered Options B-all; follow-up).
- **Pull/bootstrap/preview** — вне гейта (D4).

### D6. Гонка `Approve` (TOCTOU) не требует локов

Удаление профиля, закоммитившееся между проверкой живого профиля в
`Approve` и выдачей credentials, закрывается самим гейтом: все записи после
коммита удаления отклоняются `DEVICE_PROFILE_NOT_LIVE` — включая intra-batch
окно (delete-op + запись под тем же UUID в одном батче закрывается flip'ом
D1); записи, применённые между выдачей и коммитом удаления, были легальны в
момент применения (профиль был жив). Локировка строки профиля в `Approve`
(альтернатива для варианта A) не вводится: единая точка принуждения — гейт
записи.

### D7. Взаимодействие с wipe (ADR-029)

Решение 4.4 не меняется: wipe не трогает device-сущности. Порядок для
устройства, заставшего wipe: generation-гейт (`FULL_RESYNC_REQUIRED`) →
re-bootstrap (пустой аккаунт) → op'и outbox'а со старой привязкой
отклоняются `DEVICE_PROFILE_NOT_LIVE` (строки профиля удалены жёстко) →
пользовательский статус → ре-пейринг на новый клиентский профиль (D3).
Finding 2 закрыт: воссоздать стёртый UUID профиля устройство больше не может.

### D8. Именование и контракт

Новый код: **`DEVICE_PROFILE_NOT_LIVE`** (константа
`CodeDeviceProfileNotLive` в backend/internal/userdata/sync.go рядом с
существующими per-op кодами; клиентский hold-список — в фазе обвязки).
Спецификация `06-Backend/User Data and Sync.md` (контракт push, правила
device-scope) дополняется кодом в том же PR, что и реализация.

## Consequences

**Положительные:**
- Закрывает architecture findings 1–2 PR #61 (obligation «Follow-up + ADR»),
  включая intra-batch окно (builder check Q1 — закрыто решением owner);
- один механизм на оба сценария (удаление + wipe); единая точка принуждения;
- недеструктивно: device-сущности и токены живут до явного отзыва;
- revival профиля автоматически восстанавливает authority устройства;
- без миграций схемы и без локов в `Approve`;
- fail-closed в духе Security Principles (entitlement на Backend).

**Отрицательные / издержки:**
- новый wire-код: клиентская обвязка обязана добавить его в hold-список и
  пользовательский статус (иначе op'и потеряются на plain-rejection пути —
  митигируется Rollout: серверный гейт уходит ДО первого device-token
  клиента);
- устройство с мёртвой привязкой остаётся «активным» в `GET /v1/devices`
  (видимость статуса привязки — follow-up);
- hold'нутые op'ы занимают outbox до разрешения (митигируется D3: видимый
  статус + эскалация; пути разрешения конечны);
- один дополнительный indexed-lookup на device-token push (PK
  `(account_id, profile_id)`) — пренебрежимо.

**Риски:**
- ложный отказ живого профиля: проверка — точечный SELECT tombstone-флага;
  покрывается тестами (живой профиль → op'ы применяются как прежде);
- путаница кодов `DEVICE_PROFILE_NOT_LIVE` vs `PROFILE_DATA_STALE_EPOCH`
  (разная реакция клиента: ре-пейринг/revival vs refresh epoch) —
  разведены D1-порядком и клиентским статусом.

## Security and Platform Impact

- Security Principles: entitlement проверяется на Backend (гейт записи);
  fail-closed (отсутствие строки = не жива); коды отказов — не секреты, в
  логах допустимы по правилам существующих per-op кодов; новых секретов,
  endpoints и клиентских привилегий нет.
- Платформы: изменение server-side только. TV — основной потребитель
  pairing (ADR-021); клиентская обработка кода (TV/desktop/mobile) — фаза
  обвязки; платформенно-специфичной серверной работы нет; ограничений
  WebView/ОС на этой фазе нет.

## Rollout

Version-gating не требуется (в отличие от ADR-030 D5.2/F4): backend не в
production, device-token аутентификация введена PR #61, клиентских
потребителей device-token ещё нет — серверный гейт уходит раньше первого
клиента, который мог бы потерять op'ы на неизвестном коде. Клиентская
обвязка (hold-список + статус) — условие выпуска первого TV-клиента
pairing, а не условие деплоя гейта.

## Implementation / Migration

1. **ADR-утверждение** (владелец): статус → Approved; запись в Decision Log.
2. **Backend-фаза** (один PR, TDD RED→GREEN):
   - константа `CodeDeviceProfileNotLive = "DEVICE_PROFILE_NOT_LIVE"`;
   - per-request проверка живости привязки в Push (device-token,
     `scope.profileID != uuid.Nil`);
   - интеграция в submitted-owner гейт и stored-owner гейт
     (`lists`/`listItems`); порядок: до owner-сравнения, до epoch-гейта, до
     rule 2 (D1);
   - intra-batch flip: при применении delete-op привязанного профиля
     `commitOp` помечает вердикт запроса «мертва» для оставшихся op'ов (D1);
   - тесты: (1) tombstone-привязка + новый list op → hold, строка не
     создана; (2) wipe + profile-create под стёртым UUID → hold;
     (3) revival → op применяется; (4) account-scoped op проходит
     (граница D5); (5) непривязанный device — поведение без изменений;
     (6) session — без изменений; (7) живой профиль — регресс отсутствует;
     (8) [delete-op привязанного профиля + write-op под тем же UUID в одном
     батче] → write в hold, строка не создана (intra-batch flip D1);
   - спека `06-Backend/User Data and Sync.md`: код в контракте push.
3. **Клиентская фаза** (сливается с обвязкой pairing/device-token):
   hold-список pushQueue + пользовательский статус + эскалация (D3).
4. **Follow-ups** (вне Объёма этого ADR):
   - видимость привязки/живости профиля в `GET /v1/devices`;
   - продуктовый вопрос account-scoped authority (B-all);
   - retention мёртвых привязок/устройств (вместе с retention
     `device_pairings`).

## Related Documents

- ADR-021 QR Pairing and TV Discovery (deviceToken, sync-скоуп, revocable);
- ADR-030 Offline-First Identity Model (D3 lifecycle Device UUID, D5
  deviceId-верификация, D6.2bhold-гарантии, D7 безопасность);
- ADR-017 User Data Sync Protocol (tombstones, revival, epoch, rule 2/16);
- ADR-029 Wipe Generation Counter (wipe_generation, FULL_RESYNC_REQUIRED);
- ADR-020 §16 (reconciliation — путь пользователя при коллизиях, не затрагивается);
- `06-Backend/User Data and Sync.md` (контракт `/v1/pairing/*`, правила
  push/device-scope);
- `08-Security/Security Principles.md` (entitlement на Backend, fail-closed);
- PR #61 (merge `41c851c`) — architecture findings 1–2 (review 6409533465).