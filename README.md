# OMP v2

Мультиплатформенный клиент: Android-телефоны, Android TV (8+), LG webOS (4+),
Samsung Tizen (4+). У каждой платформы своя архитектура и своя сборка, общими
остаются контракты, дизайн-токены и правила разработки.

Репозиторий подготовлен к локальной работе **без интернета и без установки
зависимостей**: весь инструментарий — Node.js 22.13+ и git. Пакетный менеджер
(pnpm) и сетевые библиотеки понадобятся позже, когда появится реальный код.

## Платформы

| Платформа | Минимум | Технология | Сборка | Артефакт |
| --- | --- | --- | --- | --- |
| Android Phone | Android 8.0 (API 26) | Kotlin + Jetpack Compose | Gradle / Android Studio | `.apk` / `.aab` |
| Android TV | Android 8.0 (API 26) | Kotlin + Compose, 10-foot UI | Gradle / Android Studio | `.apk` |
| LG webOS | webOS 4.0 | TypeScript, без фреймворка | `npm run build:web -- webos` | `.ipk` |
| Samsung Tizen | Tizen 4.0 | TypeScript, без фреймворка | `npm run build:web -- tizen` | `.wgt` |

Подробности по каждой платформе — [docs/PLATFORMS.md](docs/PLATFORMS.md).

## Структура

```
.
├─ apps/                  приложения (по одному на платформу)
│  ├─ android-phone/      Gradle-проект: core, data, design, feature/*
│  ├─ android-tv/         Gradle-проект с фокус-навигацией
│  ├─ webos/              index.html + appinfo.json + src/
│  └─ tizen/              index.html + config.xml + src/
├─ packages/
│  ├─ core/               @omp/core — ядро TS: платформа, модули, события, конфиг
│  ├─ design/             @omp/design — токены и темы (JSON → CSS/Android/Kotlin)
│  ├─ platform-web/       @omp/platform-web — webOS/Tizen: клавиши, lifecycle, storage
│  └─ ui-web/             @omp/ui-web — компоненты и стили для ТВ-браузеров
├─ extensions/            подключаемые расширения (свои и сторонние)
├─ vendor/                сторонние репозитории (submodule / локальные ссылки)
├─ tools/                 сборка, dev-сервер, генераторы, тесты
└─ docs/                  архитектура, платформы, соглашения, git
```

Принципы: **каждый модуль — отдельная папка со своими файлами**; глобальные
функции и утилиты вынесены в отдельные файлы; дизайн и оформление — только в
`packages/design` и `*.css`-файлах, не в коде экранов.

## Быстрый старт

```bash
npm run tokens      # сгенерировать CSS/Android/Kotlin токены из packages/design
npm test            # юнит-тесты ядра (node:test, без зависимостей)
npm run build       # собрать оба web-приложения в dist/
node tools/serve.mjs dist/webos 8080
```

Проверка перед коммитом:

```bash
npm run check       # tokens + tests + сборка web-приложений
```

## Android

1. `npm run tokens` — Gradle-проекты ссылаются на сгенерированные каталоги
   `packages/design/build/android/{phone,tv}`.
2. Откройте `apps/android-phone` или `apps/android-tv` в Android Studio.
3. Gradle wrapper в каркас не входит (бинарник не коммитится). Если его нет,
   выполните в каталоге проекта `gradle wrapper` (Gradle 8.9+) — Android Studio
   подхватит созданный wrapper.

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

- ядро с определением платформы, реестром модулей (зависимости, порядок,
  изоляция ошибок), событиями, конфигом, логгером, хранилищем;
- дизайн-токены под 4 платформы и генераторы в CSS / Android XML / Kotlin;
- ТВ-UI: экран, ряды, карточки, toast, пространственная навигация фокусом;
- рабочие web-приложения webOS и Tizen с модулями и расширением-примером;
- каркасы Android Phone и TV: Compose, тема из токенов, фича-модули;
- подключение сторонних репозиториев (`vendor/`) и расширений (`extensions/`);
- генератор новых модулей, dev-сервер, тесты, CI, документация.

## Документация

| Документ | О чём |
| --- | --- |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | слои, модули, расширения, сборка |
| [docs/PLATFORMS.md](docs/PLATFORMS.md) | платформы, версии, сборка и запуск |
| [docs/CONVENTIONS.md](docs/CONVENTIONS.md) | правила кода, файлов, дизайна |
| [docs/THIRD_PARTY.md](docs/THIRD_PARTY.md) | сторонние репозитории и лицензии |
| [docs/GIT_WORKFLOW.md](docs/GIT_WORKFLOW.md) | локальная работа и переход на GitHub |
| [extensions/README.md](extensions/README.md) | контракт расширений |
