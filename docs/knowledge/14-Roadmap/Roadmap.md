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
- [ ] Shared UI shell.
- [ ] Platform adapters.
- [ ] Navigation/input model.
- [ ] Settings/localization.

## Phase 3 — Media & Services
- [ ] Player API.
- [ ] TorrServer Local/Cloud adapters.
- [ ] Jackett/jacred specifications and adapters.
- План TorrServer + User Data + Sync: `docs/superpowers/plans/2026-12-08-torrserver-userdata-sync.md` (Plans 1–6: TorrServer-адаптер, IndexedDB-хранилище пользовательских данных, sync engine, backend-домен `userdata`, playback/UI, платформенная приёмка). Phase 0 выполнен (ветка `feat/torrserver-phase0`: ADR-015..021, спеки `07-Integrations/TorrServer Integration.md` и `06-Backend/User Data and Sync.md`, research `15-Research/TorrServer Integration.md`); статус планов 1-6: proposed.
- Security-гейты CodeRabbit (PR #5): до реализации исходный план TorrServer должен получить TV-only poll secret для QR-pairing, TLS-only credentials/tokens и политику пересылки credentials на редиректах (включая HTTPS-to-HTTP); остальные плановые findings записаны в SDD-ledger и будут исправлены в исходном плане с byte-identical re-sync.

## Phase 3.5 — Backend Catalog Gateway
- [ ] OpenAPI-контракт каталога; Go-backend: TMDB gateway, кэш метаданных, image proxy.
- План: `docs/superpowers/plans/2026-12-08-seerr-tmdb-integration.md` (Plans 0–5: документация/ADR, backend, клиентский каталог, Seerr-клиент, requests+billing, авто-fulfillment; статус: proposed).
- Backend-срез каталога идёт раньше клиентского каталога и раньше Phase 4 (billing) — перестановка согласно решению №7 плана Seerr/TMDB.
- Плановые findings CodeRabbit (PR #5) до реализации будут исправлены в исходном плане Seerr/TMDB: helper контракт-тестов, дубль префикса /v1, разделение команд lint и test, scoping idempotency-ключа по аккаунту.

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
