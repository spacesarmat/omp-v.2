---
type: integration-spec
status: approved
date: 2027-01-01
tags: [player]
---

# Player Integration

Создать общий Player API, чтобы UI и сценарии не зависели от движка.

Контракт Player API - единственная точка входа для UI: экраны не импортируют классы движка.

Выбор движка утверждён в [[11-ADR/ADR-038 Player Engine and Player API|ADR-038]] (approved 2027-01-01):

Android: собственный нативный адаптер на Media3/ExoPlayer (стабильная ветка 1.11.x; версия фиксируется в новом `apps/mobile/android/gradle/libs.versions.toml`, который создаётся при реализации).

iOS: собственный Swift-модуль на AVPlayer/AVFoundation (ADR-022).

2160player и react-native-video как основной движок не используются.

Общие contracts должны описывать playback state, media source, tracks, subtitles, seek, volume, errors, capabilities и lifecycle. Возможности зависят от движка и платформы.

Границы v1: progressive `/stream` основным путём, HLS - fallback; выбор аудиодорожки и субтитров, seek, resume, буферизация, ошибки, audio focus и lifecycle; без DRM, фонового аудио, PiP, программного FFmpeg-декодера и офлайн-загрузки; portrait-only. TLS-доверие - вариант A: на Android Media3 проверяет сертификат через существующий код `OmpTls` (pin по fingerprint), на iOS - через `AVURLAsset` и делегат доверия.

Для `progress` и `history` по ADR-039 Player API отдаёт события `ready`, `started`, `paused`, `position`, `ended`, `stopped` и `getSnapshot()`; `progress` обновляется на событиях `started`, `position`, `paused`, `ended`, `stopped` (без `ready`, у него нет `positionMs`), `history` - один раз на сеанс на `ended`/`stopped` (append-only). Player API не знает `profileId`/`tmdbId`/`deviceId`: их добавляет слой интеграции. Минимальный контракт событий описан в ADR-038; полный контракт Player API финализируется в этой спеке до начала реализации.
