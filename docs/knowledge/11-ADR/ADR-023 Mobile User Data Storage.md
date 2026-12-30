---
type: adr
id: ADR-023
status: approved
date: 2026-12-11
decision_owner: spacesarmat (repository owner)
tags: [adr, userdata, storage, mobile, react-native, amends-adr-016]
---

# ADR-023: Mobile User Data Storage (поправка ADR-016)

## Status

Approved. Подтверждено владельцем spacesarmat 2026-12-11. **Amends ADR-016** (approved)
в части рантайма mobile; формулировки ADR-016 для TV/desktop WebView
остаются в силе без изменений.

## Context

ADR-016 (approved, 2026-12-08) фиксирует: «v1: IndexedDB как хранилище
пользовательских данных на всех платформах, за интерфейсом `UserDataStore`;
база `omp-userdata`», с decision driver'ом «одна реализация на всех
платформах в v1». Решение владельца от 2026-12-11 о мобильном стеке на
React Native (ADR-022) делает IndexedDB недоступным на mobile: рантайм
Hermes не имеет IndexedDB, а WebView для основного UI запрещён ТЗ. ADR-017
дополнительно требует, чтобы outbox и курсор sync лежали в хранилище
устройства (ADR-016), а WS был транспортом app-слоя.

## Decision Drivers

- Сохранить дисциплину интерфейса `UserDataStore` (ADR-016/017) -
  потребители sync/userdata не должны знать о backing-хранилище.
- Синхронизируемые данные и device-local состояние (outbox, syncState,
  источники TorrServer) остаются разделёнными по store'ам.
- Секреты по-прежнему запрещены в БД устройства (ADR-016 §4).
- Оффлайн-работу и восстановление через sync+backup сохранить.
- Не вводить WebView-only зависимости в мобильный рантайм.

## Considered Options

- **A. IndexedDB-polyfill в RN**: сохраняет «одну реализацию», но полифиллы
  IndexedDB для Hermes надёжности не гарантируют (эмуляция поверх
  file-storage, квоты, транзакции); хрупко и противоречит духу ADR-016.
- **B. Гибрид RN-shell + WebView ради IndexedDB**: нарушает запрет ТЗ на
  WebView для основного UI; отклонено.
- **C. RN-storage + SQLite за тем же `UserDataStore` (выбрано)**: настройки
  и кэш - через `StorageLike`-порт (AsyncStorage или MMKV, выбор в Фазе 2);
 userdata-сторы, outbox и syncState - SQLite (op-sqlite или нативный
  TurboModule) за интерфейсом `UserDataStore`; IndexedDB остаётся для
  TV/desktop WebView-рантаймов.
- **D. Только сервер + минимальный кэш**: противоречит ADR-016 («БД на
  устройстве») и оффлайн-требованию.

## Decision

1. **Mobile v1: два backing-хранилища за существующими интерфейсами.**
   Настройки и мелкие кэши - `StorageLike`-порт (уже существует в
   `apps/client/src/settings`) поверх AsyncStorage или MMKV (синхронный;
   выбор в Фазе 2 с обоснованием). Userdata-сторы v1 (список ADR-016 §3),
   `outbox`, `syncState` - SQLite за интерфейсом `UserDataStore`.
2. **Интерфейсная модель ADR-016 сохраняется**: тот же список сторков, то
   же разделение sync/device-local, то же версионирование миграций
   (additive-only), то же правило logout (очистка после push outbox).
3. **IndexedDB остаётся** для TV и desktop WebView-рантаймов без изменений
   (ADR-016 в этой части не затрагивается).
4. **Секреты**: Basic-креды TorrServer и токены - только Keychain/Keystore;
   в `torrserverSources` хранится только `secretRef` (ADR-016 §4 в силе,
   для mobile усиливается нативным secure storage).
5. **Decision driver ADR-016 «одна реализация на всех платформах в v1»
   заменяется на «одна интерфейсная модель, платформенные backing-
   реализации»**; ADR-016 не переписывается - эта поправка фиксируется
   здесь и добавляется в ADR-016 ссылкой «amended by ADR-023 (mobile)»
   в момент одобрения.
6. **Тесты**: IDB-backing - как сейчас (`fake-indexeddb`, vitest);
   mobile-backing - юнит-тесты интерфейса на fake-драйвере + integration
   на устройстве (S21); контракты sync (ADR-017) не меняются.

## Consequences

- `modules/userdata` (План 2 плана
  `docs/superpowers/plans/2026-12-08-torrserver-userdata-sync.md`) становится
  интерфейсом + двумя backing-реализациями; потребители (sync engine,
  profiles, torrent library) не изменяются.
- ADR-017 clause «outbox и курсор в IndexedDB (ADR-016)» читается как
  «outbox и курсор в backing-хранилище платформы» - протокол sync не
  меняется.
- Mobile получает первую SQLite-зависимость в рантайме (обоснование по
  security-правилам §17; pin версии в Фазе 2).
- Квоты/вытеснение WebView-риск для mobile снимается (SQLite без browser-
  квот); компенсация ADR-016 «сброс WebView wiping'ит данные» для mobile
  неприменима - данные переживают переустановку только через backup-
  экспорт/sync (как и заложено).

## Security and Platform Impact

- Персональные данные на mobile живут в SQLite без at-rest encryption -
  политика минимизации и retention ADR-017/ADR-016 в силе; при
  appearance OS-level encryption (Android FBE / iOS Data Protection)
  используется платформенная защита по умолчанию.
- Запрет логов с историей/infohash/профилями детей - без изменений.

## Implementation / Migration

- Реализация mobile-backing - Фаза 3 миграции RN (после одобрения ADR-022
  и этого ADR); до одобрения хранилище userdata/sync в RN не реализовывать.
- Миграция данных тестового WebView-приложения (настройки, кэш TMDB) не
  требуется: продуктивных данных нет, ключ TMDB владелец вводит заново
  (аудит §9.6).

## Related Documents

- ADR-016 (Device User Data Store - amended в части mobile),
  ADR-017 (User Data Sync Protocol), ADR-020 (User Profiles),
  ADR-022 (Mobile Stack React Native), ADR-039 (Watchlist and History Contract
  Extensions, approved 2026-12-30 - поля и tombstone для mobile SQLite).
- `docs/architecture/react-native-migration-audit.md` §9.1.
