---
type: adr
id: ADR-022
status: approved
date: 2026-12-11
decision_owner: spacesarmat (repository owner)
tags: [adr, mobile, react-native, platform]
---

# ADR-022: Mobile Stack — React Native

## Status

Approved. Подтверждено владельцем spacesarmat 2026-12-11. Основание: ТЗ «OMP v.2 —
Миграция мобильной платформы на React Native» (владелец, 2026-12-11) и
аудит `docs/architecture/react-native-migration-audit.md` (approved,
2026-12-11).

Amended 2026-12-11 (решение владельца spacesarmat; finding CodeRabbit
на PR #26; уточнение ОС устройства от 2026-12-12 — finding CodeRabbit
PR #27) — large-screen exception к решению 3: начиная с Android 16
(API 36), для приложений с targetSdk 36+ Android игнорирует
ограничения ориентации на дисплеях с smallest width ≥ 600dp (setRequestedOrientation() на таких экранах игнорируется;
временный opt-out PROPERTY_COMPAT_ALLOW_RESTRICTED_RESIZABILITY
на Android 16 ещё действует даже для targetSdk 37, но игнорируется
начиная с Android 17; приложением opt-out не декларируется); на Android
15 и ниже portrait enforced независимо от targetSdk. Контракт
portrait-only применяется к телефонам (sw < 600dp); планшетам на
Android 16+ разрешена rotation; ландшафтные раскладки планшетов не
проектируются (адаптация — отдельная будущая фаза). Манифест и
runtime не меняются; продуктовый контракт для телефонов не изменён.

## Context

Документированный мобильный стек до этого решения: «Native Host + shared
UI (уточнить)» + Kotlin/Swift bridge (`05-Platforms/Platform Strategy.md`,
`omp.project.json`, `apps/android|ios/README.md`) либо Preact в WebView
нативного хоста (черновик `docs/superpowers/specs/2026-12-09-tz-client-mobile.md`,
status draft, владельцем не подтверждён). Фактического нативного кода в
репозитории нет (единственный артефакт — тестовый WebView-хост
`test-app` в локальной ветке `test/catalog-device-mockup`, теперь на
origin). Владелец 2026-12-11 принял решение: мобильный UI — React Native
без WebView для основного UI.

## Decision Drivers

- Одна кодовая база для Android phone/tablet и iOS/iPad.
- Производительность: цель 60 FPS (120 на совместимых устройствах),
  отсутствие блокировок JS при сети (ТЗ §7).
- Запрет WebView для основного мобильного UI (ТЗ владельца).
- Переиспользование shared-ядра: `core/*` и `contracts/*` — чистый TS без
  DOM/Node (ADR-011 D5), рантайм-нейтральны для Hermes.
- TV/desktop-архитектура не затрагивается (TV = Preact/Chromium Web App;
  desktop = Tauri 2 + Preact).

## Considered Options

- **A. React Native (выбрано ТЗ владельца)**: один UI-стек для phone/tablet/iOS;
  Hermes + New Architecture; bare-проект в `apps/mobile` (pnpm workspace
  `apps/*` уже существует). Минусы: первая Gradle/Xcode-тулчейна в
  репозитории; UI-форк относительно TV/desktop.
- **B. Flutter/Dart**: запрещён ТЗ владельца.
- **C. Чистый натив (Kotlin + Swift, прежний документированный план)**:
  максимум контроля, двойная стоимость UI и две кодовые базы; отклонён
  решением владельца в пользу RN.
- **D. Гибрид (RN-shell + WebView для UI)**: переиспользует Preact-клиент
  целиком, но нарушает запрет ТЗ на WebView для основного UI.
- **E. Статус-кво (Preact в WebView нативного хоста)**: черновик mobile-ТЗ;
  superseded решением владельца 2026-12-11.

## Decision

1. **Мобильный UI — React Native** (актуальная стабильная ветка 0.8x; точная
   версия фиксируется в Фазе 2 миграции), рантайм **Hermes**, **New
   Architecture** (Fabric/TurboModules/JSI) включена.
2. **Bare RN-проект в `apps/mobile`** (без Expo-обвязки framework'а);
   Android/iOS-каталоги внутри `apps/mobile/` (требование allowlist
   `tools/ci/architecture-checks.mjs`); пакет `@omp/mobile` в pnpm workspace.
3. **Portrait-only** для мобильного клиента (решение владельца 2026-12-11;
   контракт переносится из `test-app/app/src/main/AndroidManifest.xml`;
   large-screen exception — см. поправку в Status: телефоны — portrait,
   планшеты на Android 16+ — rotation разрешена при targetSdk 36+).
4. **Кэш изображений** по контракту механики-ТЗ §3.4 (LRU 300 файлов,
   eviction по дате, 10 s timeout, network fallback) — реализация в RN
   (нативный модуль или готовая обёртка), контракт не меняется.
5. **Shared-код переиспользуется**: `core/*`, `contracts/*`, дизайн-токены
   (30 шт., 1:1 с Penpot), i18n, TMDB-модель каталога. Presentation-слой
   мобильного клиента — нативный rewrite (Preact/DOM не переносится).
6. **Платформенные возможности — только за интерфейсами общих слоёв**
   (`DiscoveryProvider`, `SecretStore`, будущий Player API), реализации в
   `apps/mobile/src/platform/` (Dependency Rules; ADR-002).
7. **Без динамической загрузки кода**: все RN-библиотеки bundle'ятся на
   этапе сборки (ADR-008); зависимости — с обоснованием и pin'ом
   (security-правила §17).
8. **TV и desktop не затрагиваются**: `apps/client` (Tizen/webOS, Preact/
   Chromium) и Tauri desktop остаются как есть; общие пакеты сохраняют
   baseline Chromium-53-синтаксиса, потребляемый TV-бандлом.
9. **Документы к обновлению после одобрения**: `omp.project.json`,
   `README.md`, `05-Platforms/Platform Strategy.md` (mobile-строки),
   `05-Platforms/Mobile and Desktop.md`, `02-Architecture/Architecture
   Overview.md`, `apps/android|ios/README.md`, Roadmap; формулировка
   «80–90% shared code» в Project Overview требует переформулировки
   (shared = core/contracts/токены, не UI).

## Consequences

- Мобильный UI — отдельная кодовая база (`apps/mobile`); «shared UI» для
  мобильных больше не выполняется, shared остаются ядро, контракты и
  дизайн-токены.
- Первая в репозитории Gradle/Xcode-тулчейна: CI получает Android-джоб
  (ubuntu + JDK + gradlew, SHA-pinned официальные actions) и iOS-джоб
  (macOS-раннер — отсутствует, фиксируется как ограничение).
- Черновик mobile-ТЗ от 2026-12-09 (Preact в WebView) superseded; его
  продуктовые требования (онбординг, 8 состояний каталога, экраны
  TorrServer, security-правила) остаются входом для RN-реализации.
- Технический риск: ajv компилирует валидаторы через `new Function` на
  import-time; smoke-тест на Hermes в Фазе 2, fallback — AJV standalone
  precompile (см. аудит §9.2).
- Хранилище мобильных данных требует поправки ADR-016 — см. ADR-023.

## Security and Platform Impact

- Ключи/токены (TMDB v4, TorrServer Basic-креды) — только Keychain/Keystore
  (security-правила §12; ADR-015/016); keystores подписи — только CI
  secrets (§7, §11).
- Portrait-only (с large-screen exception — см. поправку в Status) и
  лимиты кэша изображений — продуктовые контракты владельца; контракт
  для телефонов переносится без изменений.
- TorrServer-топология mobile не меняется: Android Phone — форма A только
  после engine-spike, iOS — сетевой до формы C (ADR-015).

## Implementation / Migration

- Фазы 0–7 с критериями выхода: `docs/architecture/react-native-migration-
  audit.md` §8. Фаза 0 (блокер): ADR-016-поправка (ADR-023), этот ADR,
  research/ADR по плееру.
- Верификация на устройстве: Android — S21 (adb); iOS — при наличии
  macOS/устройства, иначе фиксируется как ограничение приёмки.

## Related Documents

- ADR-011 (Core Implementation Stack), ADR-002 (Modular Platform),
  ADR-008 (Plugin Policy), ADR-015/018 (TorrServer), ADR-021 (QR pairing),
  ADR-023 (Mobile User Data Storage — поправка ADR-016).
- `docs/architecture/react-native-migration-audit.md` (approved, 2026-12-11).
- `05-Platforms/Platform Strategy.md`, `05-Platforms/Mobile and Desktop.md`
  (mobile-строки superseded после одобрения).
