# OMP v2

Мультиплатформенный клиент: Android-телефоны и планшеты, Android TV (8+),
LG webOS (4+), Samsung Tizen (4+), iPhone и iPad (iOS 15+). У каждой платформы
своя архитектура и своя сборка, общими остаются контракты, дизайн-токены и
правила разработки. Дизайн мобильных приложений (Android и iOS) — один общий
шаблон.

Репозиторий подготовлен к локальной работе **без интернета и без установки
зависимостей**: весь инструментарий — Node.js 22.13+ и git. Пакетный менеджер
(pnpm) и сетевые библиотеки понадобятся позже, когда появится реальный код.

## Платформы

| Платформа | Минимум | Технология | Сборка | Артефакт |
| --- | --- | --- | --- | --- |
| Android Phone / Tablet | Android 8.0 (API 26) | Kotlin + Jetpack Compose | Gradle / Android Studio | `.apk` / `.aab` |
| Android TV | Android 8.0 (API 26) | Kotlin + Compose, 10-foot UI | Gradle / Android Studio | `.apk` |
| iPhone / iPad | iOS 15.0 | SwiftUI | XcodeGen + Xcode | `.ipa` |
| LG webOS | webOS 4.0 | TypeScript, без фреймворка | `npm run build:web -- webos` | `.ipk` |
| Samsung Tizen | Tizen 4.0 | TypeScript, без фреймворка | `npm run build:web -- tizen` | `.wgt` |

Телефоны и планшеты Android и iPhone/iPad используют **общий шаблон дизайна** —
[MOBILE_DESIGN.md](docs/MOBILE_DESIGN.md). Подробности по платформам —
[docs/PLATFORMS.md](docs/PLATFORMS.md).

## Структура

```
.
├─ apps/                  приложения (по одному на платформу)
│  ├─ android-phone/      Gradle-проект: core, data, design, feature/* (телефон + планшет)
│  ├─ android-tv/         Gradle-проект с фокус-навигацией
│  ├─ ios/                SwiftUI-проект: App, Core, Data, Design, Feature/*
│  ├─ webos/              index.html + appinfo.json + src/
│  └─ tizen/              index.html + config.xml + src/
├─ packages/
│  ├─ core/               @omp/core — ядро TS: платформа, модули, события, конфиг
│  ├─ design/             @omp/design — токены (JSON → CSS/Android/Kotlin/Swift)
│  ├─ platform-web/       @omp/platform-web — webOS/Tizen: клавиши, lifecycle, storage
│  └─ ui-web/             @omp/ui-web — компоненты и стили для ТВ-браузеров
├─ extensions/            подключаемые расширения (свои и сторонние)
├─ vendor/                сторонние репозитории (submodule / локальные ссылки)
├─ tools/                 сборка, dev-сервер, генераторы, тесты
└─ docs/                  архитектура, платформы, соглашения, ADR, индекс
```

Принципы: **каждый модуль — отдельная папка со своими файлами**; глобальные
функции и утилиты вынесены в отдельные файлы; дизайн и оформление — только в
`packages/design` и `*.css`-файлах, не в коде экранов.

## Быстрый старт

```bash
npm run tokens      # сгенерировать токены: CSS, Android (Kotlin/XML), Swift
npm test            # юнит-тесты ядра (node:test, без зависимостей)
npm run build       # собрать оба web-приложения в dist/
node tools/serve.mjs dist/webos 8080
```

Проверка перед коммитом (то же, что делает CI):

```bash
npm run pr          # = npm run check: tokens + i18n + tests + web build + smoke
npm run hooks:install   # pre-commit, commit-msg, pre-push + шаблон коммита
```

Правила участия — [CONTRIBUTING.md](CONTRIBUTING.md), стандарт репозитория —
[docs/tasks/git-standard.md](docs/tasks/git-standard.md).

## Android

1. `npm run tokens` — Gradle-проекты ссылаются на сгенерированные каталоги
   `packages/design/build/android/{mobile,tv}`.
2. Откройте `apps/android-phone` или `apps/android-tv` в Android Studio.
3. Gradle wrapper в каркас не входит (бинарник не коммитится). Если его нет,
   выполните в каталоге проекта `gradle wrapper` (Gradle 8.9+) — Android Studio
   подхватит созданный wrapper.

Телефонное приложение поддерживает планшеты и работает строго в портретной
ориентации: `screenOrientation="portrait"`, `resizeableActivity="false"`, при
ширине ≥ 600dp шаблон масштабируется (см. [MOBILE_DESIGN.md](docs/MOBILE_DESIGN.md)).

## iOS

```bash
npm run tokens                 # создаст apps/ios/OMP/Design/Generated/OmpTokens.swift
cd apps/ios
xcodegen generate              # проект генерируется из project.yml
open OMP.xcodeproj
```

Нужны macOS, Xcode 15+ и XcodeGen (`brew install xcodegen`). Проект
`OMP.xcodeproj` не коммитится. Поддержка iPhone и iPad — `TARGETED_DEVICE_FAMILY: "1,2"`,
общий шаблон с Android. Подробнее — [apps/ios/README.md](apps/ios/README.md).

## webOS / Tizen

```bash
npm run build                 # dist/webos, dist/tizen
npm run dev:webos             # сборка + сервер на http://127.0.0.1:8080
npm run dev:tizen             # сборка + сервер на http://127.0.0.1:8081
```

Готовые каталоги упаковываются штатными средствами:

```bash
ares-package dist/webos -o dist              # webOS CLI → dist/com.omp.webos_0.1.0_all.ipk
tizen package -t wgt -s <profile> -- dist/tizen
```

## Что уже есть

- ядро с определением платформы (включая iOS), реестром модулей (зависимости,
  порядок, изоляция ошибок), событиями, конфигом, логгером, хранилищем;
- дизайн-токены: общая мобильная тема для Android и iOS, отдельные темы для
  Android TV, webOS и Tizen; генераторы в CSS / Android XML / Kotlin / Swift;
- общий мобильный шаблон: Compose и SwiftUI с одинаковой структурой экрана и
  масштабированием на планшетах ([MOBILE_DESIGN.md](docs/MOBILE_DESIGN.md));
- ТВ-UI: экран, ряды, карточки, toast, пространственная навигация фокусом;
- рабочие web-приложения webOS и Tizen с модулями и расширением-примером;
- каркасы Android Phone/Tablet, Android TV и iOS: фича-модули, темы из токенов;
- подключение сторонних репозиториев (`vendor/`) и расширений (`extensions/`);
- генератор новых модулей (включая iOS), dev-сервер, тесты, CI, документация.

## Документация

| Документ | О чём |
| --- | --- |
| [docs/INDEX.md](docs/INDEX.md) | индекс документации, заданий и ADR |
| [docs/KNOWLEDGE.md](docs/KNOWLEDGE.md) | Obsidian, ADR и граф кода |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | слои, модули, расширения, сборка |
| [docs/PLATFORMS.md](docs/PLATFORMS.md) | платформы, версии, сборка и запуск |
| [docs/MOBILE_DESIGN.md](docs/MOBILE_DESIGN.md) | общий шаблон для Android и iOS |
| [docs/CONVENTIONS.md](docs/CONVENTIONS.md) | правила кода, файлов, дизайна |
| [docs/CI.md](docs/CI.md) | PR Actions: локальный прогон, act, GitHub |
| [docs/THIRD_PARTY.md](docs/THIRD_PARTY.md) | сторонние репозитории и лицензии |
| [docs/GIT_WORKFLOW.md](docs/GIT_WORKFLOW.md) | локальная работа, GitHub, хуки |
| [docs/tasks/git-standard.md](docs/tasks/git-standard.md) | Git Standard: файлы, хуки, защита `main` |
| [CONTRIBUTING.md](CONTRIBUTING.md) | как участвовать: ветки, коммиты, PR |
| [SECURITY.md](SECURITY.md) | приватный отчёт об уязвимостях |
| [CHANGELOG.md](CHANGELOG.md) | история изменений |
| [extensions/README.md](extensions/README.md) | контракт расширений |

## Задания для внешних моделей

Готовые ТЗ, которые можно вставить в новый чат целиком:

- [docs/tasks/mobile-template.md](docs/tasks/mobile-template.md) — мобильный шаблон Android + iOS (портретный);
- [docs/tasks/i18n.md](docs/tasks/i18n.md) — локализация: английский как основной, русский перевод и пользовательские языки;
- [docs/tasks/git-standard.md](docs/tasks/git-standard.md) — единый Git Standard: файлы, хуки, защита `main`, критерии приёмки.
