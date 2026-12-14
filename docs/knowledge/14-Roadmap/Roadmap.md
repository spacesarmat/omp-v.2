---
type: roadmap
status: proposed
tags: [roadmap]
---

# OMP v.2 — Roadmap

Ориентировочная последовательность, без обещания дат.

## Phase 0 — Foundation
- [x] Проверить структуру репозитория и актуальность документации.
- [x] Утвердить архитектурные границы и ADR.
- [x] Минимальные CI architecture checks.

## Phase 1 — Core
- [x] Module contracts и registry.
- [x] Lifecycle и dependency resolution.
- [x] Event contracts.
- [x] Diagnostics и fault isolation.

## Phase 2 — Client
- [x] Shared UI shell.
- [x] Platform adapters.
- [x] Navigation/input model.
- [x] Settings/localization.
- Выполнено skeleton-срезом (ветка `feat/client-app-shell`, план `docs/superpowers/plans/2026-12-10-client-app-shell.md`, 2026-12-10): shell с nav-моделью трёх платформ (bottom-bar / side-bar / top-rail), адаптеры платформ (touch / pointer-keyboard / d-pad), настройки ru/en с localStorage-персистентностью, i18n с English fallback. Экраны-заглушки заменяются по своим ТЗ (каталог — отдельный workstream); TV-верификация на устройстве отложена.

## Phase 3 — Media & Services
- [ ] Player API.
- [ ] TorrServer Local/Cloud adapters.
- [ ] Jackett/jacred specifications and adapters.
- План TorrServer + User Data + Sync: `docs/superpowers/plans/2026-12-08-torrserver-userdata-sync.md` (Plans 1–6: TorrServer-адаптер, IndexedDB-хранилище пользовательских данных, sync engine, backend-домен `userdata`, playback/UI, платформенная приёмка). Phase 0 выполнен (ветка `feat/torrserver-phase0`: ADR-015..021, спеки `07-Integrations/TorrServer Integration.md` и `06-Backend/User Data and Sync.md`, research `15-Research/TorrServer Integration.md`); статус планов 1-6: proposed.
- Security-гейты CodeRabbit (PR #5) — закрыты в плане (ветка `docs/phase3-gates-security`, 2026-12-14): исходный план TorrServer получил TV-only poll secret для QR-pairing, TLS-only credentials/tokens (креды/токены только по HTTPS, кроме loopback) и политику пересылки credentials на редиректах (strip `Authorization`, запрет HTTPS→HTTP); остальные плановые findings будут исправлены в исходном плане с byte-identical re-sync.

## Phase 3.5 — Backend Catalog Gateway
- [ ] OpenAPI-контракт каталога; Go-backend: TMDB gateway, кэш метаданных, image proxy.
- План: `docs/superpowers/plans/2026-12-08-seerr-tmdb-integration.md` (Plans 0–5: документация/ADR, backend, клиентский каталог, Seerr-клиент, requests+billing, авто-fulfillment; статус: proposed).
- Backend-срез каталога идёт раньше клиентского каталога и раньше Phase 4 (billing) — перестановка согласно решению №7 плана Seerr/TMDB.
- Плановые findings CodeRabbit (PR #5) — закрыты в плане (ветка `docs/phase3-gates-security`, 2026-12-14): в исходном плане Seerr/TMDB исправлены helper контракт-тестов (`contracts/api/src/test-helpers.ts`), дубль префикса /v1 в `servers`, разделение команд lint и test и scoping idempotency-ключа по аккаунту.

## Phase 4 — Backend
- [ ] Account/Auth.
- [ ] Subscription/entitlement.
- [ ] API contracts и tenant isolation.

## Phase 5 — Platform validation
- [ ] Windows/macOS.
- [ ] Android Phone/TV.
- [ ] iOS.
- [ ] Tizen.
- [ ] webOS.

## Phase 6 — Extensibility
- [ ] Official extension contracts.
- [ ] Plugin trust/permissions.
- [ ] Compatibility and release policy.

## Mobile migration (React Native, ADR-022)
- [x] ADR-022 (mobile stack) и ADR-023 (mobile storage, поправка ADR-016) — approved 2026-12-11; аудит миграции `docs/architecture/react-native-migration-audit.md` — approved.
- [ ] Плеер: верификация `15-Research/Media Player Candidates.md` + ADR «Player API + engine».
- [x] Фаза 2 (apps/mobile skeleton) — done 2026-12-11: bare RN 0.89.0, ajv smoke на Hermes ok, CI mobile-android (аудит §8).
- [ ] Фазы 3–7 миграции (аудит §8).
