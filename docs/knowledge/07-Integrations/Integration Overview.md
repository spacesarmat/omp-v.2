---
type: integration
status: proposed
tags: [integrations]
---

# Integration Overview

Интеграции подключаются через adapters и стабильные внутренние contracts.

Кандидаты: TorrServer Local/Cloud, Jackett, jacred, DHT crawler, 2160player, AVFoundation, Seerr (research), TMDB (research).

Парсеры Ulov + Jackett развёрнуты server-side (2026-12-26, ветка
feat/parsers-billing; реестр + health-статусы в omp-billing, открытый
доступ, поиск в приложении — отдельное ТЗ) —
[[07-Integrations/Parsers Ulov and Jackett|Parsers Ulov and Jackett]].

Seerr и TMDB: план интеграции - `docs/superpowers/plans/2026-12-08-seerr-tmdb-integration.md` (статус: proposed; решения фиксируются в ADR-012..014 и research-документе при выполнении Phase 0 этого (Seerr/TMDB) плана).

TorrServer: план интеграции (два режима: на устройстве для desktop/mobile и сетевой LAN/Cloud; на TV не устанавливается; mDNS-обнаружение и QR-пейринг для ТВ) + хранение и синхронизация пользовательских данных (профили, семейный экран, библиотека торрентов с дедупликацией) - `docs/superpowers/plans/2026-12-08-torrserver-userdata-sync.md`. Phase 0 выполнен (ветка `feat/torrserver-phase0`): решения ADR-015..021, спеки `07-Integrations/TorrServer Integration.md` и `06-Backend/User Data and Sync.md`, research `15-Research/TorrServer Integration.md`; статус планов 1-6: proposed.

Перед интеграцией проверить upstream repository, license, актуальную версию, API, packaging, security boundary, deployment/update model и стоимость сопровождения. Не предполагать API jacred без анализа upstream.
