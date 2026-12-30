---
type: adr
id: ADR-016
status: approved
date: 2026-12-08
decision_owner: spacesarmat (repository owner)
tags: [adr, userdata, storage, indexeddb]
---

# ADR-016: Device User Data Store

## Status

Approved. Decisions приняты в рамках Phase 0 плана
`docs/superpowers/plans/2026-12-08-torrserver-userdata-sync.md`; допущения
владельца приняты как есть 2026-12-08.

Amended by ADR-023 (approved 2026-12-11) в части mobile: IndexedDB
остаётся для TV/desktop WebView-рантаймов; mobile (React Native, ADR-022)
использует SQLite/Storage за тем же интерфейсом `UserDataStore`.
Формулировки ADR-016 для TV/desktop не изменены.

## Context

Пользовательские данные (профили, прогресс, история, watchlist, библиотека
торрентов, связи торрент↔медиа) должны жить на устройстве и переживать оффлайн,
перезапуск и переключение профиля; синхронизация между устройствами аккаунта
выполняется
отдельным протоколом (ADR-017). Хранилище должно работать одинаково на desktop,
mobile и TV-рантаймах (WebView без нативных БД-мостов в v1).

## Decision Drivers

- Одна реализация на всех платформах в v1 (TV/mobile/desktop).
- Синхронизируемые данные и device-local состояние (источники TorrServer,
  outbox, курсор) разделены по store'ам.
- Секреты никогда не попадают в БД устройства.
- Восстановление данных при сбросе WebView/квотах - через sync + backup.

## Considered Options

- **A. IndexedDB везде** (выбрано): одна реализация, работает на TV/mobile/
  desktop; минус: квоты/вытеснение, слабые запросы, нет at-rest encryption.
- **B. SQLite через нативные мосты** (Tauri plugin-sql, Room, GRDB) + IndexedDB
  на TV: долговечнее и транзакционно, но 3+ реализации и миграции в каждой;
  TV-ветка всё равно отдельная.
- **C. Гибрид**: IndexedDB для синхронизируемых данных, SQLite для кэша
  каталога/оффлайн-метаданных на desktop/mobile - направление после v1.
- **D. Только сервер + минимальный кэш**: противоречит требованию «БД на
  устройстве» и оффлайн-просмотру истории.

## Decision

1. **v1: IndexedDB** как хранилище пользовательских данных на всех платформах,
   за интерфейсом `UserDataStore`; база `omp-userdata`.
2. **SQLite - только кэш** (каталог/метаданные), позже и за тем же интерфейсом
   `UserDataStore`; синхронизируемые данные в v1 не переносятся в SQLite.
3. **Store'ы v1**: `meta`, `profiles`, `progress`, `history`, `watchlist`,
   `favorites`, `ratings`, `lists`, `listItems`, `prefs`, `torrents`,
   `torrentMediaLinks`, `outbox`, `syncState`, `torrserverSources`,
   `torrentSources`, `imageCache`. Device-local (не синхронизируются): `meta`
   (deviceId/activeProfileId), `outbox`, `syncState`, `torrserverSources`,
   `torrentSources`, `imageCache`.
4. **Секреты запрещены в IndexedDB**: Basic-креды TorrServer и любые токены -
   только secure storage платформы; в `torrserverSources` хранится только
   `secretRef` (ссылка), не значение.
5. **Миграции**: версионирование `onupgradeneeded`, шаги `v1→v2…` только
   additive; старые данные не удаляются без явной миграции; при несовместимой
   версии - экспорт и пересоздание.
6. **Logout/смена аккаунта**: device-копия синхронизируемых данных очищается
   после успешного push outbox (сервер - источник истины); при незапушенных
   op'ах пользователь предупреждается и предложение backup-экспорта.
   Реализовано (ADR-030 app-wiring, client-срез 2, 2026-12-23): drain до
   очистки сессии (stop → awaitIdle → финальный push); при countOutbox===0 -
   полное удаление per-account БД `omp-userdata-<accountId>`, при остатке -
   предупреждение + backup-экспорт (БД сохраняется, данные досинхронизируются
   при следующем входе в тот же аккаунт); blocked/error при удалении -
   консервативно: syncError + исход `{ state: 'unpushed',
   exportAvailable: false }` (blocked НЕ отменяет удаление - запрос остаётся
   в очереди IndexedDB и стирает БД, когда блокирующие соединения закроются,
   spec §5.3; same-name open ждёт за ним в connection queue, spec §2.8.2 -
   стор не переоткрывается, retention НЕ гарантируется, экспорт не
   предлагается; кросс-табная координация writers/deletion - follow-up),
   fail-safe: logout не блокируется.

## Consequences

- Квоты и вытеснение: браузер может evict storage под давлением - компенсация:
  `navigator.storage.persist()` request, лимит `imageCache` по байтам,
  экспорт/импорт как backup, sync как путь восстановления.
- Слабые запросы: индексация и фильтрация на приложении (индексы:
  `history.byStartedAt`, `progress.byUpdated`, `outbox.byNextAttempt`,
  `watchlist.byAddedAt`, `profiles.byName`, `torrents.byAddedAt`,
  `torrentMediaLinks.byMedia`).
- Нет шифрования at-rest: компенсация - минимизация данных (никаких секретов,
  минимум персональных полей, magnet/трекеры не синхронизируются).
- Сброс WebView wiping'ит данные: экспорт/импорт + sync закрывают сценарий.
- Интерфейс `UserDataStore` позволяет позже добавить SQLite-реализацию кэша
  без изменения потребителей.

## Security and Platform Impact

- Персональные данные (история, библиотека торрентов, профили детей) - на
  устройстве без at-rest encryption: политика минимизации и retention
  (удаление аккаунта, tombstones) описана в ADR-017 и спецификации 0.8.
- Запрет логов с историей/infohash/профилями детей - на уровне UI-слоя и
  diagnostics-обёрток (ADR-017 privacy).
- IndexedDB доступен в WebView на всех целевых платформах (включая Tizen/webOS
  4+); нативные мосты не требуются в v1.

## Implementation / Migration

- Реализация - `modules/userdata` (План 2): тонкая обёртка над IndexedDB без
  тяжёлых ORM; тесты через `fake-indexeddb` (vitest).
- Очистка logout по п.6 - в `apps/client` (ADR-030 app-wiring, срез 2,
  2026-12-23): сервис `userDataSync` drains движок до logout и удаляет
  per-account БД `omp-userdata-<accountId>` при пустом outbox; при остатке -
  backup-экспорт, БД остаётся; при blocked/error удалении - syncError +
  `{state:'unpushed', exportAvailable:false}` без экспорта (см. README
  клиента и `04-Modules/User Data.md`).
- Legacy-данные мигрируют в первый личный профиль (ADR-020), не в семейный экран.

## Related Documents

- ADR-017 (User Data Sync Protocol), ADR-019 (Torrent Library Sync),
  ADR-020 (User Profiles and Family Screen), ADR-039 (Watchlist and History
  Contract Extensions, approved 2026-12-30)
- `docs/superpowers/plans/2026-12-08-torrserver-userdata-sync.md` (Data Model,
  План 2)