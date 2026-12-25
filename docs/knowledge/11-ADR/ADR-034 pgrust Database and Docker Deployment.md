---
type: adr
id: ADR-034
status: approved
date: 2026-12-25
decision_owner: spacesarmat (repository owner)
tags: [adr, backend, infrastructure, database]
---

# ADR-034: Database pgrust и Docker-развёртывание серверной части

## Status
Approved (решение владельца 2026-12-25). Обновляет ориентиры «PostgreSQL» и
«Docker-компоновка» в Backend Overview / ADR-010 в части выбора БД и формы
развёртывания.

## Context
Владелец задокументировал стек: серверная часть — Rust (стратегический
ориентир), web — React + Vite, mobile — React Native (ADR-022). Фактически
runnable backend — Go (`backend/cmd/omp-server`, email-MVP ADR-005, userdata
ADR-030), БД — PostgreSQL через pgx. Владелец выбрал: БД — pgrust
(https://github.com/malisper/pgrust, drop-in Postgres-18-совместимая БД на
Rust) в приложении и в серверной части; серверную часть вести в Docker с
возможностью переноса на реальный сервер; разработку сервера вести параллельно
с клиентской частью. Вопрос «какой серверный компонент контейнеризовать»
владельцу задан 2026-12-25; ответ: существующий Go-бэкенд + pgrust.

## Decision Drivers
- pgrust wire/SQL-совместим с Postgres 18 → pgx и миграции работают без
  изменений кода (Repository-First: не переписывать рабочий бэкенд).
- Docker-образ pgrust `malisper/pgrust:v0.4-beta` — drop-in замена образа
  `postgres` (те же env/volume), multi-arch.
- Переносимость на реальный сервер: 12-factor (env-конфиг, state в volume),
  как требует ADR-010.
- Параллельная разработка сервера и клиента без остановки клиентской линии.

## Considered Options
- **1 — Существующий Go-бэкенд + pgrust в Docker** (выбран владельцем).
- **2 — Новый Rust-сервер с нуля + Docker** (соответствовал бы ориентиру
  «Rust», но выбрасывал бы рабочий MVP).
- **3 — Оба** (Go-образ сейчас + Rust-скелет).

## Decision
Вариант **1**: контейнеризуется существующий Go-бэкенд (`backend/Dockerfile`,
статический бинарь, миграции встроены) + pgrust (`malisper/pgrust:v0.4-beta`)
в `infrastructure/docker/docker-compose.yml`. Rust остаётся стратегическим
ориентиром серверной части; переписка Go→Rust — отдельное решение, не
предполагается здесь.

## Consequences
- Рабочий MVP сразу в образе; код Go-бэкенда не меняется (только добавлены
  Dockerfile/compose/.env.example).
- Секреты — только в `.env` (gitignored); compose содержит секретов нет.
- pgrust: **AGPL-3.0**, версия **v0.4-beta** (production-readiness цель —
  Q1 2027). Для распространяемого продукта нужна лицензионная оценка
  (follow-up, владелец: «делаем»); заложен путь миграции на
  Postgres-совместимую БД при смене решения (владелец: «да заложить»).
- Healthcheck compose использует `psql` (он есть в образе pgrust); наличие
  `pg_isready` в образе не подтверждено — healthcheck намеренно на psql.
- «БД в приложении» (mobile): только wasm-сборка pgrust, и только если
  синхронизация с серверной частью работает без проблем (владелец: условное
  «да»); отдельная проверка/ADR до реализации.

## Security and Platform Impact
- Plaintext HTTP MVP: наружу только через reverse-proxy с TLS (cmd/README.md,
  ADR-032 для LAN).
- БД не публикуется наружу (нет port mapping у `db`).
- AGPL-3.0: серверная изоляция по сети снижает copyleft-риски распространения;
  итоговая оценка — follow-up.

## Implementation / Migration
1. `backend/Dockerfile` — multi-stage Go build → distroless/static:nonroot.
2. `infrastructure/docker/docker-compose.yml` — `db` (pgrust) + `omp-server`.
3. `infrastructure/docker/.env.example` — шаблон секретов (`.env` gitignored).
4. Проверка: docker build образа; локальный прогон compose — follow-up после
   подтверждения Healthcheck psql на устройстве/сервере.
5. Перенос на реальный сервер: тот же compose + `.env`; state — в volume
   (бэкапы по ADR-010).

## Related Documents
- `06-Backend/Backend Overview.md`, `01-Project/Project Overview.md` (стек)
- ADR-005 (email login), ADR-010 (deployment topology), ADR-030 (userdata),
  ADR-032 (LAN plaintext), ADR-033 (TorrServer mDNS bridge)
- https://github.com/malisper/pgrust