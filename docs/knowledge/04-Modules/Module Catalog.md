---
type: catalog
status: active
tags: [modules]
---

# Module Catalog

Кандидаты, не подтверждение реализации:

| Область | Назначение | Статус |
|---|---|---|
| Media Catalog | Библиотека медиа | idea |
| Search | Поиск по источникам | idea |
| Player | Общий Player API | proposed |
| Downloads | Загрузки, если входят в scope | idea |
| Services Manager | Подключение сервисов | proposed |
| Accounts | Учётная запись и сессии | proposed |
| Billing | Подписки и entitlement | proposed |
| Localization | Языки и пользовательские переводы | proposed |
| Settings | Настройки и импорт/экспорт | proposed |
| Updates | Обновления | idea |
| Subtitles | Субтитры | idea |
| Metadata | Метаданные медиа | idea |
| TorrServer | Подключение TorrServer: адаптеры Local/Cloud, discovery, локальный движок | proposed |
| User Data | Пользовательские данные на устройстве (IndexedDB, outbox, sync engine) | implemented ([User Data](User%20Data.md)) |
| User Data Transport | HTTP-транспорт к /v1/sync/* + devices/register (XHR-порт, Chromium 53) | implemented (PR #64 смерджён 2026-12-21) |
| Profiles | Личные профили и семейный экран | proposed |
| Pairing | QR-пейринг TV с телефоном/десктопом (device code flow) | proposed |
| Engine Manager | Выбор и fallback torrent-движков (TOR-005), событийный мост | in-progress |

Создавать страницу модуля после появления реального scope. Указывать contracts, зависимости, платформы, permissions, тесты и владельца.
