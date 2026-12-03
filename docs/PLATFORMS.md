# Платформы

## Матрица поддержки

| Платформа | Минимальная версия | Движок | Технология | Артефакт |
| --- | --- | --- | --- | --- |
| Android Phone | Android 8.0 (API 26) | ART | Kotlin 2.0 + Compose (Material3) | `.apk` / `.aab` |
| Android TV | Android 8.0 (API 26) | ART | Kotlin 2.0 + Compose | `.apk` |
| LG webOS | webOS 4.0 (2018) | Chromium **53** | TypeScript → IIFE-бандл | `.ipk` |
| Samsung Tizen | Tizen 4.0 (2018) | Chromium **M56** | TypeScript → IIFE-бандл | `.wgt` |

Версии движков (по документации производителей): webOS 4.0 — Chromium 53,
webOS 5.0 — 68, webOS 6.0 — 79; Tizen 4.0 — M56, 5.0 — M63, 6.0 — M76.
Ориентируемся на **самый старый** движок: Chromium 53.

## Ограничения кода (общие для webOS и Tizen)

Сборщик только снимает типы, но не транспилирует. Поэтому в коде, который
попадает в бандл, запрещены конструкции новее Chromium 53:

| Нельзя | Появилось | Чем заменить |
| --- | --- | --- |
| `async` / `await` | Chrome 55 | промисы, `sequence()` из ядра |
| `?.` / `??` | Chrome 80 | явные проверки |
| поля класса (`class A { x = 1 }`) | Chrome 72 | присваивание в конструкторе |
| spread объектов `{...a}` | Chrome 60 | `Object.assign({}, a)` или явные поля |
| `flex`/`grid` `gap` | Chrome 84 | `margin` у соседей |
| `inset: 0` | Chrome 87 | `top/right/bottom/left` |
| `String.padStart`, `Object.entries` | 57 / 54 | свои хелперы |

Можно: `class`, `let/const`, стрелочные функции, шаблонные строки, деструктуризация,
`Map`/`Set`, `Promise`, `for...of`, CSS-переменные, `calc()`, flexbox без gap.

Проверка после сборки:

```bash
node tools/build-web.mjs
grep -nE "(^|[^.])async |await |\?\." dist/webos/bundle.js
```

## Android Phone

```
apps/android-phone/
├─ settings.gradle.kts
├─ build.gradle.kts
├─ gradle/libs.versions.toml     версии AGP/Kotlin/Compose в одном файле
└─ app/
   ├─ build.gradle.kts           minSdk 26, sourceSets подключают токены
   └─ src/main/java/com/omp/phone/
      ├─ OmpApplication.kt       создаёт AppContainer
      ├─ MainActivity.kt         собирает FeatureHost из модулей
      ├─ core/                   FeatureModule, FeatureHost, AppContainer
      ├─ data/                   модели + репозиторий
      ├─ design/Theme.kt         Material3-тема из токенов
      └─ feature/home/           HomeFeature + HomeScreen
```

Сборка:

```bash
npm run tokens                      # обязательно до первой сборки
cd apps/android-phone
gradle wrapper                      # если wrapper ещё не создан (или Android Studio)
./gradlew :app:assembleDebug
./gradlew :app:installDebug         # на подключённый телефон
```

Проверка на устройстве: `adb logcat -s OMP` (тег задаётся в логгере приложения).

## Android TV

Структура та же, отличия:

- `namespace`/`applicationId` — `com.omp.tv`;
- манифест: `android.software.leanback` required, `touchscreen` not required,
  `LEANBACK_LAUNCHER`, баннер `@drawable/tv_banner`;
- главный экран — 10-foot UI с принудительным стартовым фокусом;
- тема — ТВ-набор токенов (`packages/design/build/android/tv`).

```bash
npm run tokens
cd apps/android-tv
./gradlew :app:assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

Для эмулятора Android TV: в Android Studio выберите образ TV (API 26+).

## LG webOS (4.0+)

```
apps/webos/
├─ appinfo.json          манифест webOS (id com.omp.webos)
├─ index.html
├─ app.config.json       конфиг сборки (entry, стили, копируемые файлы)
└─ src/
   ├─ main.ts            сборка приложения
   ├─ platform-hooks.ts  webOS-специфика (Back, фон)
   ├─ modules/           модули экранов
   └─ data/              данные
```

Разработка:

```bash
npm run dev:webos                 # сборка + http://127.0.0.1:8080
```

Упаковка и установка (webOS CLI, `ares-*`):

```bash
npm run build:web -- webos
ares-package dist/webos -o dist            # → dist/com.omp.webos_0.1.0_all.ipk
ares-setup-device                          # один раз: адрес ТВ и ключ
ares-install --device tv dist/com.omp.webos_0.1.0_all.ipk
ares-launch --device tv com.omp.webos
ares-inspect --device tv --app com.omp.webos   # devtools
```

На ТВ включите Developer Mode (LG Developer Mode app) и запомните passphrase.
Кнопка Back приходит кодом `461`, цветные кнопки — `408–411`.

## Samsung Tizen (4.0+)

```
apps/tizen/
├─ config.xml            манифест Tizen (id com.omp.tizen, package com.omp)
├─ index.html
├─ app.config.json
└─ src/
   ├─ main.ts
   ├─ platform-hooks.ts  Tizen-специфика (двойной Back → exit)
   ├─ modules/
   └─ data/
```

Разработка:

```bash
npm run dev:tizen                 # сборка + http://127.0.0.1:8081
```

Упаковка (Tizen Studio / CLI, профиль безопасности должен быть создан):

```bash
npm run build:web -- tizen
tizen package -t wgt -s <profile> -o dist -- dist/tizen
tizen install -n dist/OMP.wgt -t <target>
tizen run -p com.omp.tizen -t <target>
```

Подключение ТВ: `sdb connect <ip>:26101`, затем `sdb devices`.
Кнопка Back приходит кодом `10009` и событием `tizenhwkey` (`keyName: "back"`).

## Как проверять на реальном железе

1. Соберите приложение и запустите на устройстве (команды выше).
2. Включите remote debugging:
   - webOS — `ares-inspect`;
   - Tizen — Tizen Studio → Web Inspector, либо `chrome://inspect` через sdb-туннель;
   - Android — `chrome://inspect` для WebView не нужен, используется logcat.
3. Проверьте: первый экран, навигацию стрелками, Back, выход из приложения,
   поведение после сворачивания, поворот/смену входа (HDMI).

## Известные риски

- Старые прошивки webOS 4 могут отдавать Chromium 53 без поддержки части API —
  проверяйте на конкретной модели, а не «в среднем по платформе».
- Tizen 4 ограничивает память веб-приложения (десятки МБ) — большие постеры
  надо кэшировать и резать по размеру.
- Store-требования (иконки, баннеры, скриншоты) отличаются от dev-заглушек в
  `apps/*/icon.png`; перед публикацией замените их.
