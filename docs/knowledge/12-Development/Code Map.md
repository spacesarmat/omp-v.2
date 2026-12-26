---
type: development
status: active
tags: [omp, development, search]
---

# Code Map

Индекс поиска по коду: «модуль → ключевые файлы → entry points → contracts». Обновлять при добавлении/переименовании модулей и ключевых каталогов. Стек поиска и порядок применения — в корневом `AGENTS.md`, раздел «Поиск по коду».

## Монорепозиторий

| Каталог | Назначение |
|---|---|
| `apps/` | точки входа клиентских приложений |
| `core/` | фундаментальная инфраструктура (composition, diagnostics, event-bus, module-manager, engine-manager, permissions, contracts, rust) |
| `contracts/` | межмодульные и API contracts (`api`, `events`, `torrent-engine`) |
| `modules/` | независимые функциональные модули (`torrserver`, `userdata`, `userdata-transport`) |
| `platform/` | платформенные адаптеры (пока только README — целевой слой) |
| `backend/` | серверная часть (Go `omp-server`) |
| `infrastructure/` | Docker-стек и deployment |
| `tests/` | сквозные тесты |
| `docs/knowledge/` | база знаний (Obsidian Vault), ADR, спецификации |

## Web/TV-клиент — `apps/client`

- Entry: `src/main.tsx` → `src/App.tsx`.
- Навигация и фокус: `src/navigation/` (вкл. `content-focus.ts` — pane + горизонтальный скролл rail-лент).
- Сессии: `src/session/sessionStore.ts` (tokenKind: email/device), `src/auth/`, `src/splash/`.
- Backend-адаптер: `src/services/backend.ts` (+ `backend.test.ts`) — fetch с deadline.
- Каталог TMDB: `src/tmdb/`, `src/components/` (LoginScreen, CatalogScreen и др.).
- Стилизация: `src/styles/tv.css` (TV-правила скоуплены `[data-omp-platform='tv']`; базовый уровень Chromium 53 — без `max()`/`clamp()`, flex gap, backdrop-filter; guard-тест `src/chromium53-api-guard.test.ts`).
- Прочее: `src/i18n/`, `src/settings/`, `src/platform/`, `src/qr.ts`, `src/version.ts`, `src/polyfills.ts`.

## Mobile-клиент — `apps/mobile`

- `src/app/` — composition/вход; `src/app/engine.ts` — движковый стек (EngineManager + EventBus + rust-local adapter; `LocalEngineControl`/`readLocalEngineState` для экрана и gate); `src/ui/CatalogScreen.tsx` — каталог (режимы, сетки, фильтры); `src/data/tmdb-cache-storage.ts` — pass-through кеш TMDB (ключ `omp.tmdb.key.v1` в AsyncStorage).
- TorrServer-срез: `src/ui/TorrServerScreen.tsx` + `src/ui/AuthModal.tsx`; `src/services/` — `torrserverDiscovery.ts` (backend-мост ADR-033 + native mDNS, дедуп, probe), `torrserverListModel.ts`, `torrserverGate.ts` (решение home/screen), `backendAuth.ts` (email-логин), `torrserverCredentials.ts` (креды), `torrserverTrustFlow.ts` (подтверждение fingerprint), `networkBindings.ts`/`networkSwitch.ts` (SSID→источник, авто-switch); строки — `src/i18n/`.
- `src/platform/` — платформенные адаптеры: `secureStore.ts` (Keystore SecretStore), `nsd.ts` + `torrent-engine/NativeOmpNsd.ts` (NsdManager mDNS), `tlsFingerprint.ts` + `torrent-engine/NativeOmpTls.ts` (SHA-256 SPKI, OkHttp без redirects), `wifi.ts` + `torrent-engine/NativeOmpWifi.ts` (SSID), `trustFlowPlatform.ts`, `uuid.ts` (Hermes uuidV4); `src/smoke/` — smoke-тесты.
- Android native (TurboModules): `android/app/src/main/java/com/omp/mobile/` — `OmpNsdModule.kt`, `OmpTlsModule.kt`, `OmpWifiModule.kt` (+ packages, регистрация в `MainApplication.kt`); permissions — `AndroidManifest.xml`.
- Портрет-only, edge-to-edge; splash `max(128px, 35.56vmin)`; кнопки `#F5B700` + текст `#101115`.

## Backend — `backend/` (Go)

- Entry: `cmd/` (omp-server); `internal/db/` — доступ к БД и миграции (`migrations/`, SQL; ограничения pgrust v0.4-beta учтены, malisper/pgrust#157).
- Домены: `internal/auth/` (email-MVP: `/v1/auth/email/code`, `/v1/auth/email/verify`, `/v1/devices`), `internal/userdata/` (sync), `internal/mdnsbridge/` (LAN-discovery TorrServer: re-announcement refresh, bounded re-probe, eviction на reads; `/v1/torrserver/instances` — 404 при выключенном `TORRSERVER_MDNS` — ожидаемо).
- `api/`, `configs/`, `Dockerfile`; тесты — Go-тесты в пакете каждого `internal/*`.

## Модули — `modules/`

- `torrserver/` — discovery (`src/discovery/backendProvider.ts` — deadline на endpoint fetch и body wait), probe (`src/discovery/probe.ts`), backend-мост; тесты `*.test.ts`.
- `userdata/`, `userdata-transport/` — пользовательские данные и транспорт синхронизации.
- Шаблон нового модуля: `modules/README_MODULE_STARTER.md`.

## Contracts — `contracts/`

- `api/` — REST-контракты; `events/` — шина событий; `torrent-engine/` — контракты torrent-движка.

## Инфраструктура — `infrastructure/docker/`

- `docker-compose.yml` (backend + pgrust `malisper/pgrust:v0.4-beta`; `DATABASE_URL` override), `.env.example` (секреты только в gitignored `.env`).

## Стек поиска (порядок применения)

1. **Этот Code Map** — индекс «какой модуль за что отвечает».
2. **Serena (LSP)** — символьный уровень: `find_symbol`, `find_referencing_symbols`, `find_declaration`, `find_implementations`, `get_symbols_overview`, safe rename.
3. **graphify** — архитектурный граф репо (`graphify-out/`): `query`, `path`, `explain`, god-nodes, сообщества.
4. **ripgrep/glob** — точный текстовый поиск (`grep`, `glob` инструменты).
5. **Greptile knowledge base** — синтезированные документы подсистем (namespace `f8330591-0da7-4025-9c94-d3983d5b19d6`): `search_knowledge_base`, `get_knowledge_base_document` (индекс — `index.md`).

Перед написанием нового кода — Repository-First: проверить существующие реализации через пункты 1–4.