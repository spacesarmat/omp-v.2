# Платформы

## Матрица поддержки

| Платформа | Минимальная версия | Движок | Технология | Артефакт |
| --- | --- | --- | --- | --- |
| Android Phone / Tablet | Android 8.0 (API 26) | ART | Kotlin 2.0 + Compose (Material3) | `.apk` / `.aab` |
| Android TV | Android 8.0 (API 26) | ART | Kotlin 2.0 + Compose | `.apk` |
| iPhone / iPad | iOS 15.0 | UIKit/SwiftUI | Swift 5.9 + SwiftUI | `.ipa` |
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

## Android Phone / Tablet

```
apps/android-phone/
├─ settings.gradle.kts
├─ build.gradle.kts
├─ gradle/libs.versions.toml     версии AGP/Kotlin/Compose в одном файле
└─ app/
   ├─ build.gradle.kts           minSdk 26, sourceSets подключают токены mobile
   └─ src/main/java/com/omp/phone/
      ├─ OmpApplication.kt       создаёт AppContainer
      ├─ MainActivity.kt         собирает FeatureHost из модулей
      ├─ core/                   FeatureModule, FeatureHost, AppContainer
      ├─ data/                   модели + репозиторий
      ├─ design/Theme.kt         Material3-тема из токенов
      └─ feature/home/           HomeFeature + HomeScreen
```

Планшеты поддерживаются тем же приложением. Ориентация строго портретная:
`android:screenOrientation="portrait"` и `android:resizeableActivity="false"`
(многооконный режим выключен). При ширине ≥ 600dp шаблон масштабируется на
`layout.tablet-scale` (см. [MOBILE_DESIGN.md](MOBILE_DESIGN.md)). Отдельного APK
для планшетов нет.

Сборка:

```bash
npm run tokens                      # обязательно до первой сборки
cd apps/android-phone
gradle wrapper                      # один раз: wrapper не коммитится (Gradle 8.9+)
./gradlew :app:assembleDebug
./gradlew :app:installDebug         # на подключённый телефон/планшет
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
gradle wrapper                      # one time: the wrapper is not committed (Gradle 8.9+)
./gradlew :app:assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

Для эмулятора Android TV: в Android Studio выберите образ TV (API 26+).

## iOS (iPhone + iPad, 15.0+)

```
apps/ios/
├─ project.yml             описание проекта для XcodeGen (источник правды)
├─ OMP/
│  ├─ App/                 OmpApp, RootView
│  ├─ Core/                AppContainer, FeatureModule/FeatureHost
│  ├─ Data/                модели + репозиторий
│  ├─ Design/              Theme.swift + Generated/OmpTokens.swift
│  └─ Feature/Home/        HomeFeature + HomeView
└─ Tests/OmpTests/         XCTest на реестр модулей
```

Сборка (только macOS):

```bash
npm run tokens                      # создаёт Design/Generated/OmpTokens.swift
cd apps/ios
xcodegen generate                   # создаёт OMP.xcodeproj из project.yml
open OMP.xcodeproj
```

Консольная проверка без подписи:

```bash
xcodebuild -project OMP.xcodeproj -scheme OMP \
  -destination 'generic/platform=iOS Simulator' \
  CODE_SIGNING_ALLOWED=NO build

xcodebuild -project OMP.xcodeproj -scheme OMP \
  -destination 'platform=iOS Simulator,name=iPhone 15' test
```

Особенности:

- `OMP.xcodeproj` не коммитится — он генерируется (`project.yml` в git);
- `TARGETED_DEVICE_FAMILY: "1,2"` — iPhone и iPad одним приложением;
- iPad: только портрет, Split View отключён (`UIRequiresFullScreen`); iPhone:
  только портрет (ландшафт и upside-down не поддерживаются);
- дизайн общий с Android-телефоном: тема `mobile` из `packages/design`;
- минимальная версия iOS 15 (SwiftUI `Color(uiColor:)`, `@Environment(\.horizontalSizeClass)`).

Для запуска на устройстве задайте `DEVELOPMENT_TEAM` в `project.yml`
(или в Signing & Capabilities в Xcode).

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
npm run tokens                      # required before the first build
npm run build:web -- webos
ares-package dist/webos -o dist            # → dist/com.omp.webos_0.1.0_all.ipk
ares-setup-device                          # один раз: адрес ТВ и ключ
ares-install --device tv dist/com.omp.webos_0.1.0_all.ipk
ares-launch --device tv com.omp.webos
ares-inspect --device tv --app com.omp.webos   # devtools
```

На ТВ включите Developer Mode (LG Developer Mode app) и запомните passphrase.
Кнопка Back приходит кодом `461` (`disableBackHistoryAPI: true` - the app receives keydown `461`; with `false` the platform itself walks the history the app pushed via `pushState` and only then fires `popstate`, while at the entry page it leaves the app instead - see the Back bullet below), цветные кнопки — `403–406`.

**Политика версий и требования.** Базовая версия — webOS 4.0 (Chromium 53):
один IIFE-бандл без отдельной сборки под версию, более новые ТВ получают его же.

| Параметр | Значение |
| --- | --- |
| Минимальная версия | webOS 4.0 (2018) |
| Движок | Chromium 53 (baseline) |
| Новее | 5.0 — Chromium 68, 6.0 — Chromium 79, 22+ — уточнять по документации LG |
| Сборка | один IIFE-бандл, без отдельной сборки под версию |
| Артефакт | `.ipk`, id `com.omp.webos` |
| Разрешение | 1920×1080 с масштабированием под 4K |

- Код обязан исполняться на Chromium 53; конструкции новее — только с feature
  detection и fallback (см. «Ограничения кода» выше).
- `Intl.PluralRules` недоступен — плюрализация вручную (см.
  [tasks/i18n.md](tasks/i18n.md)).
- Управление: стрелки/Enter, Back (код `461`; на 5.0+ проверить
  `webOS.platformBack()`), цветные `403–406`, play/pause `415`/`19`, каналы
  `427`/`428`.
- Back: `disableBackHistoryAPI: true` (keydown `461` -> handler; the app owns navigation, and at the entry page the second press within 2 s calls `webOS.platformBack()` - Home launcher on webOS <= 5.0, exit popup on 6.0+ - or `window.close()` when webOSTV.js is absent) or `false` (the platform navigates itself, the app only gets `popstate`: restore state there, never `history.back()` again); `history.back()` при наличии истории, иначе подсказка/выход.
- Жизненный цикл: `visibilitychange` → пауза логов и сети, возобновление на
  `visible`.
- `appinfo.json`: `id`, `version`, `vendor`, `type=web`, `main`, `title`, `icon`,
  `largeIcon`, `bgColor`, `splashBackground`; при необходимости —
  `requiredPermissions`, `handlesRelaunch`, `resolution`, `disableBackHistoryAPI`.
- Производительность baseline: холодный старт ≤ 5 с на железе 2018 г.; постеры
  кэшировать и резать по размеру.
- QA-матрица: 4.0 — обязательная (baseline), 5.0/6.0 — обязательная, 22+ — smoke.
- Публикация: подпись `.ipk`, иконки и скриншоты 1920×1080 (LG Seller Lounge).

Числа производительности — целевые ориентиры, уточняются на конкретной модели.

## Samsung Tizen (4.0+)

```
apps/tizen/
├─ config.xml            манифест Tizen (application id Ompapp0001.omp, package Ompapp0001)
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
npm run tokens                      # required before the first build
npm run build:web -- tizen
tizen package -t wgt -s <profile> -o dist -- dist/tizen
tizen install -n dist/OMP.wgt -t <target>
tizen run -p <package>.omp -t <target>
```

Note: `Ompapp0001` in config.xml is a placeholder for the author certificate
profile id: replace it before packaging. The installed application id then
becomes `<package>.omp`, which is what `tizen run -p` expects.

Подключение ТВ: `sdb connect <ip>:26101`, затем `sdb devices`.
Кнопка Back приходит кодом `10009` и событием `tizenhwkey` (`keyName: "back"`).

## Как проверять на реальном железе

1. Соберите приложение и запустите на устройстве (команды выше).
2. Включите remote debugging:
   - webOS — `ares-inspect`;
   - Tizen — Tizen Studio → Web Inspector, либо `chrome://inspect` через sdb-туннель;
   - Android — logcat;
   - iOS — Safari → Develop → выбранный симулятор/устройство.
3. Проверьте: первый экран, навигацию стрелками, Back, выход из приложения,
   поведение после сворачивания, смену входа (HDMI) — для ТВ.
4. Мобильные платформы — дополнительно на планшете: ширина ≥ 600dp/pt (в
   портрете), 4 колонки, Split View на iPad не активируется, поворот не меняет
   раскладку.

## Известные риски

- Старые прошивки webOS 4 могут отдавать Chromium 53 без поддержки части API —
  проверяйте на конкретной модели, а не «в среднем по платформе».
- Tizen 4 ограничивает память веб-приложения (десятки МБ) — большие постеры
  надо кэшировать и резать по размеру.
- iOS-проект генерируется XcodeGen: после `npm run tokens` и правок
  `project.yml` нужен повторный `xcodegen generate`.
- Портретная фиксация на iPad опирается на `UIRequiresFullScreen`: на новых
  iPadOS ключ может игнорироваться, и приложение станет resizeable. Это надо
  проверить на конкретной версии ОС; для iPhone ограничение работает всегда.
- На больших экранах Android 12L+ `resizeableActivity="false"` система может
  игнорировать (принудительный multi-window). В полноэкранном режиме ориентация
  остаётся портретной; проверяйте на конкретной модели планшета.
- Store-требования (иконки, баннеры, скриншоты) отличаются от dev-заглушек в
  `apps/*/icon.png`; перед публикацией замените их. Для iOS иконка и
  launch screen пока не заданы.
