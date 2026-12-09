---
type: platform
platform: [tizen, webos]
status: proposed
tags: [tv]
---

# Tizen and webOS

TV-клиент — Web App. Учитывать управление пультом, focus navigation, ограниченные ресурсы, Web Runtime differences, store policies и lifecycle.

Нельзя рассчитывать на запуск произвольного локального серверного процесса. TV подключается к TorrServer в LAN (без подписки) или в Cloud (только при активной подписке, ADR-004).

Проверки: remote key mapping, focus restoration, память/производительность, playback, закрытие приложения и минимальные версии ОС.
