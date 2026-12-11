---
type: workflow
status: active
tags: [testing, android, device-test]
---

# Device Test Workflow (test APK)

Сборка, установка и отладка тестового APK (`test-app`) — WebView-хоста,
который грузит собранный клиент `apps/client/dist` из assets. Тестовый
артефакт (не production-хост): без bridge, с включённой remote-отладкой
WebView. Процессы: [[Engineering Workflow]] (шаг Verify).

Источники фактов: `test-app/build.ps1`, `test-app/cdp-probe.mjs`,
`test-app/app/src/main/AndroidManifest.xml`,
`test-app/app/src/main/java/com/omp/testapp/MainActivity.java`.
Версии инструментов проверены на машине владельца 2026-12-11.

## 1. Инструменты

| Инструмент | Версия (проверено 2026-12-11) | Назначение |
|---|---|---|
| Node.js | v24.21.0 | сборка клиента (Vite 8), запуск cdp-probe |
| pnpm | 12.26.0 | package manager (поле `packageManager` в корневом package.json) |
| OpenJDK (javac) | 21.0.12.1, в PATH | компиляция MainActivity + R.java |
| Android SDK build-tools | 36.0.0 (`%LOCALAPPDATA%\Android\Sdk\build-tools\36.0.0`) | aapt2, d8, zipalign, apksigner |
| Android platform | android-34 (`%LOCALAPPDATA%\Android\Sdk\platforms\android-34\android.jar`) | android.jar для aapt2/javac |
| Android platform-tools (adb) | 1.0.41 (`%LOCALAPPDATA%\Android\Sdk\platform-tools\adb.exe`) | установка, запуск, logcat, forward |
| PowerShell | 7+ | build.ps1 использует кодировку `utf8NoBOM` (в Windows PowerShell 5.1 её нет) |

Параметры APK: min-sdk 26, target-sdk 34, d8 `--min-api 26`. Gradle не
используется (test-only артефакт, сборка напрямую инструментами SDK).
adb в PATH отсутствует — вызывать по полному пути
`%LOCALAPPDATA%\Android\Sdk\platform-tools\adb.exe` (или добавить
platform-tools в PATH).

## 2. Debug keystore

Подпись debug-ключом из `%USERPROFILE%\.android\debug.keystore`
(PKCS12):

- storepass и keypass: `android`;
- build.ps1 подписывает alias-ом `AndroidDebugKey`; стандартный
  debug-keystore содержит alias `androiddebugkey` — поиск alias в Java
  KeyStore регистронезависим (проверено keytool на keystore владельца),
  поэтому оба написания работают.

Если keystore отсутствует, создать стандартный debug-keystore (каталог
`.android` создаётся явно: OpenJDK 21 не создаёт родительский каталог
для `debug.keystore` сам):

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.android" | Out-Null
keytool -genkeypair -keystore "$env:USERPROFILE\.android\debug.keystore" `
  -storetype PKCS12 -storepass android -keypass android `
  -alias androiddebugkey -keyalg RSA -keysize 2048 -validity 10000 `
  -dname "CN=Android Debug,O=Android,C=US"
```

## 3. Сборка APK

Из корня репозитория (если node_modules ещё нет — сначала `pnpm install`):

```powershell
pwsh test-app\build.ps1
```

Результат: `test-app\build\omp-test.apk`.

Что делает build.ps1 internally (по шагам в скрипте):

1. пересобирает веб-клиент (`pnpm --dir $root --filter @omp/client build`) —
   без этого в APK попадает устаревший dist;
2. стейджит `apps/client/dist` в `assets/www` и снимает атрибут
   `crossorigin` из index.html в стейдж-копии (WebView file://-origin —
   «null», crossorigin-атрибут Vite ломает загрузку ES-модулей; сам dist
   не изменяется);
3. aapt2 link (manifest + assets + R.java, min-sdk 26 / target-sdk 34);
4. javac (R.java + MainActivity против android.jar);
5. d8 → classes.dex (все .class, включая анонимные inner-классы);
6. сборка APK: записи base.apk с forward-slash путями (aapt2 на Windows
   пишет `\` в путях assets — Android их не принимает; `.arsc` остаётся
   несжатым и выровненным) + classes.dex;
7. zipalign -f -p -v 4;
8. apksigner подпись debug-keystore (см. выше).

Корень репозитория скрипт выводит из собственного расположения
(`Split-Path -Parent $PSScriptRoot`) — сборка работает из любого checkout.

## 4. Установка и запуск

```powershell
$adb = "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe"
& $adb install -r test-app\build\omp-test.apk
& $adb shell am start -n com.omp.testapp/.MainActivity
```

Приложение: label «OMP Test», portrait-only (решение владельца
2026-12-11), package `com.omp.testapp`. Хост грузит
`https://appassets.androidplatform.net/assets/www/index.html?platform=mobile`
через shouldInterceptRequest (паттерн WebViewAssetLoader без androidx):
bundle — ES-модуль, file:// origin «null» его блокирует, поэтому assets
отдаются с синтетического https-origin.

Логи хоста (asset-ошибки, image-cache):

```powershell
& $adb logcat -s OMP-WEB:*
```

## 5. CDP-проб (отладка WebView)

MainActivity включает `WebView.setWebContentsDebuggingEnabled(true)`
(test-only сборка). `cdp-probe.mjs` выполняет произвольное JS-выражение в
контексте страницы через Chrome DevTools Protocol
(`Runtime.evaluate`, returnByValue) и печатает `VALUE <json>`.

Forward DevTools-сокета WebView (стандартная процедура для Android
WebView; порт 9222 зашит в cdp-probe.mjs):

```powershell
$adb = "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe"
$webViewPid = (& $adb shell pidof com.omp.testapp).Trim()
& $adb forward tcp:9222 "localabstract:webview_devtools_remote_$webViewPid"
```

Запуск пробы (из корня репозитория; приложение должно быть запущено и
страница загружена):

```powershell
node test-app\cdp-probe.mjs "1+1"
# VALUE 2
```

Коды выхода: 0 — выражение вычислено (`VALUE ...`); 1 — исключение в
выражении (`EXCEPTION ...`), нет page-таргетов (`NO_PAGE_TARGETS ...`)
или таймаут 8 с (`TIMEOUT`). Сброс forward: `& $adb forward --remove tcp:9222`.

Проба полезна для проверки состояния на устройстве без ручного
взаимодействия: содержимое localStorage (настройки, TMDB-каталог-кэш),
DOM-состояние экранов, замеры. Пример: проверка наличия TMDB-ключа в
настройках — `node test-app\cdp-probe.mjs "Boolean(JSON.parse(localStorage.getItem('omp.settings.v1') || '{}').tmdbApiKey)"`
(печатается только `true`/`false`; значение ключа в вывод пробы не
попадает — см. ниже).

## 6. On-device image cache

Механика каталога (mechanics TZ 3.4): постеры image.tmdb.org
перехватываются хостом, скачиваются один раз (таймауты 10 с) и кладутся
в `getCacheDir()/omp-img-cache` (лимит 300 файлов, eviction — старые);
далее отдаются из папки, включая offline. Файлы кэша — `<md5(url)>` +
расширение; незавершённая загрузка пишется в `.part` и удаляется при
ошибке (try-with-resources).

## 7. Безопасность: TMDB-ключ

Ключ TMDB владельца хранится только device-local в localStorage тестового
WebView (Settings → TMDB; ADR-016 device-local settings). Ключ не
эхо-ится, не логируется и не коммитится: не выводить его целиком в
logcat/probe-выводы, не добавлять в docs-файлы. Проверка ключа — кнопка
«Проверить» (GET /configuration, без кэширования) или probe на наличие
записи settings без печати значения.

## Связанные документы

- [[Engineering Workflow]] — шаг Verify (адресные тесты, CI, платформенные проверки).
- [[Platform Strategy]] — mobile: Native Host + WebView (тестовый хост следует этой стратегии).
- Модуль каталога: mechanics TZ «Механика каталога TMDB» (docs/superpowers/specs).