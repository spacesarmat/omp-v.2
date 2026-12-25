# Mobile Catalog — TMDB (Design Spec)

Дата: 2026-12-25. Статус: подтверждён владельцем (вариант A + правки по пустому состоянию). Приложение: `apps/mobile` (React Native, ADR-022), устройство-проверка S21.

## Intent and why

Таб «Каталог» в мобильном приложении должен показывать данные TMDB. Сейчас на экране Home — демо-постеры. Цель задачи: подключить реальные данные TMDB каталога через ключ, введённый владельцем на устройстве (вариант A), с подсказкой «где взять ключ» и заделом под будущий встроенный ключ.

## Варианты

- **A. Ключ на устройстве (выбран).** Владелец вводит TMDB API-ключ в настройках/на экране каталога; приложение ходит в TMDB напрямую (`fetch`). Работает сегодня, без backend.
- **B. Backend-gateway (`/v1/catalog/*`, ключ на сервере).** Продуктовое направление (ADR-012..014), но backend — скаффолд; отложено до готовности gateway.

## Goals

- Экран «Каталог» (таб в bottom bar) с сеткой постеров 3 колонки по Penpot «Каталог TMDB» (постеры 2:3, gap 8, отступы 16).
- Пустое состояние без ключа (по решению владельца 2026-12-25, **без** скелет-сетки):
  - заголовок «Нет ключа TMDB»;
  - подсказка «Бесплатный ключ: themoviedb.org → Settings → API»;
  - кнопка-ссылка «Зарегистрироваться и получить ключ» → `Linking.openURL('https://www.themoviedb.org/settings/api')`;
  - поле ввода ключа + кнопка «Сохранить» (жёлтая кнопка OmpButton, жёлтый outline OmpInput);
  - строка атрибуции TMDB («This product uses the TMDB API but is not endorsed or certified by TMDB»).
- С ключом: загрузка (скелет-сетка), успех (сетка), ошибка (+ «Повторить»), пусто (ключ есть, данных нет).
- Кэш и rails-логика — из существующего tmdb-ядра (см. Reuse).

## Non-goals

- Детали материала, фильтры/табы «Фильмы/Сериалы/Жанры», поиск, switch «Только в библиотеке TorrServer» — отдельные задачи.
- Backend-gateway, нативный image-cache, встроенный ключ (только точка расширения).
- Penpot-макет нового состояния — дизайн опирается на существующую доску «Каталог TMDB» + tokens.

## Reuse (Repository-First)

- `apps/client/src/tmdb/client.ts` + `catalog.ts` — TMDB-клиент и rails-модель (кэш 6ч/60 записей, auth-эвристика, покрыты тестами). Миграционный аудит (`docs/architecture/react-native-migration-audit.md`) рекомендует REUSE через относительный импорт (вариант B аудита); promote в `core/tmdb` — после этого, отдельным решением. Metro уже watched-ит корень репо (`watchFolders`), относительный импорт работает без правок конфига.
- `apps/mobile/src/ui/components.tsx` (OmpButton/OmpInput), `tokens.ts` — без ad-hoc значений.
- Transport: RN `fetch` (ядро client.ts параметризуется транспортом — проверить при портировании).

## Key resolution (задел под встроенный ключ)

`resolveTmdbKey(): string | undefined` — единственная точка доступа к ключу:

1. `EMBEDDED_KEY` (экспорт-константа, сейчас `undefined`) — будущее внедрение через build-конфиг/env без изменения кода каталога;
2. storage: `@react-native-async-storage/async-storage`, ключ записи `omp.tmdb.key.v1`.

Dependency Control: async-storage — новая зависимость mobile. Обоснование: стандарт RN-решения для key-value storage, активно сопровождается, нет альтернативы в проекте; только для хранения ключа.

## Constraints

- Только токены Penpot/TZ §5.4; portrait-only; edge-to-edge (уже сделано).
- Ключ хранится на устройстве и НЕ логируется; в репозиторий не коммитится.
- Нет commit/push без разрешения владельца.

## Verification

- `pnpm typecheck` + `gradlew assembleRelease` + install на S21 (`R5CR102C5AA`).
- Скриншоты: пустое состояние (без ключа), сохранение ключа → загрузка → сетка (реальные данные), ошибка (невалидный ключ) + «Повторить».
- Тесты tmdb-ядра не ломаются (`pnpm test` в apps/client).

## Out of scope / follow-ups

- promote tmdb-ядра в `core/tmdb`;
- встроенный ключ (build-конфиг);
- детали/фильтры/поиск;
- Inter Tight шрифт (уже follow-up).