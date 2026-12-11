---
type: workflow
status: active
tags: [testing, android, spike, rust, torrent-engine]
---

# Rqbit Android Spike — Device Checks (Фаза 3)

Каноническая процедура воспроизведения device-проверок spike-бинарника
`rqbit-android-spike` (librqbit 9.1.0 на Android), выполненная в Фазе 3
(`docs/superpowers/plans/2026-12-11-rust-engine-plan.md`, отчёт:
`docs/superpowers/reports/2026-12-11-rust-engine-phase3-spike.md`).

Исходники: `core/rust/spikes/rqbit-android/` (отдельный cargo workspace,
не member `core/rust` — DEC-3A). Бинарник тонкий: session + встроенный
HTTP API librqbit; все проверки = внешние HTTP-запросы с ПК.

## 1. Предусловия

| Компонент | Значение |
|---|---|
| Toolchain | rust 1.100.1 (`rust-toolchain.toml` spike), target `aarch64-linux-android` |
| NDK | 28.2.13676358 (`ANDROID_NDK_HOME` или `%LOCALAPPDATA%\Android\Sdk\ndk\<версия>`) |
| adb | `%LOCALAPPDATA%\Android\Sdk\platform-tools\adb.exe` (не в PATH) |
| Устройство | arm64, Android 12+ (проверено на Samsung SM-G998B, Android 15) |

PowerShell 7+; команды adb в одинарных кавычках (pwsh не раскрывает `$(...)`).

## 2. Сборка

```powershell
pwsh -File core\rust\spikes\rqbit-android\build-android.ps1
# артефакт: core\rust\spikes\rqbit-android\target\aarch64-linux-android\release\rqbit-android-spike
```

TLS-стек: rustls/ring (без OpenSSL). Фактические версии зависимостей —
`Cargo.lock` spike-воркспейса.

## 3. Deploy и запуск на устройстве

```powershell
$adb = "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe"
& $adb -s <device> push core\rust\spikes\rqbit-android\target\aarch64-linux-android\release\rqbit-android-spike /data/local/tmp/rqbit-android-spike
# Windows adb push переносит режим хост-файла; без расширения бинарник приезжает
# как 0666 и запуск падает с Permission denied — выставляем execute-бит:
& $adb -s <device> shell 'chmod 755 /data/local/tmp/rqbit-android-spike'
& $adb -s <device> shell 'nohup /data/local/tmp/rqbit-android-spike serve --dir /data/local/tmp/rqbit-spike --downloads /data/local/tmp/rqbit-downloads > /data/local/tmp/rqbit-spike.log 2>&1 &'
& $adb -s <device> forward tcp:18080 tcp:18080
```

**Аутентификация API (обязательна по умолчанию).** Loopback не изолирует
приложения на Android: любое приложение с INTERNET-разрешением достучится до
127.0.0.1:18080, а встроенный HTTP API имеет мутирующие маршруты (`/torrents`,
`/delete`, `/limits`) без собственной аутентификации (CWE-306; CodeRabbit PR #24).
Поэтому spike включает HTTP basic auth (librqbit `HttpApiOptions.basic_auth`)
со **случайным паролем на сессию**:

```powershell
# токен печатается в лог при старте (лог доступен только adb-оператору):
& $adb -s <device> shell 'grep "basic auth" /data/local/tmp/rqbit-spike.log'
#   -> HTTP API basic auth: user=spike pass=<32-hex>
```

Либо задать creds явно: `--api-auth user:pass` в команде `serve`. Все HTTP-
запросы ниже выполняются с `-u spike:<token>` (или заданными creds).

API слушает **только loopback** (`127.0.0.1:18080`): бинарник отклоняет
не-loopback `--listen` (plain HTTP + basic auth = CWE-319: credentials и
данные видны сетевому наблюдателю). `adb forward` работает через loopback
устройства; удалённый доступ — только через `adb forward` или
операторский зашифрованный туннель. Порт можно менять через
`--listen 127.0.0.1:<port>`.

## 4. Проверки чек-листа Фазы 3 (с ПК, `http://127.0.0.1:18080`)

Тест-контент — только легальный/public-domain (в Фазе 3: официальные
Ubuntu-торренты canonical). Magnet — **без `&tr=`** (DHT-only): HTTPS-трекер
announce паникует на чистом native-бинарнике без JVM (finding ENC-3B,
отчёт Фазы 3, раздел 4).

Все HTTP-запросы выполняются с basic auth: `$auth = "spike:<token>"` (или
заданные через `--api-auth` creds), см. раздел 3.

| Шаг | Команда |
|---|---|
| Список торрентов | `curl.exe -s -u $auth http://127.0.0.1:18080/torrents` |
| Добавить magnet | `curl.exe -s -u $auth -X POST --data-binary "@magnet.txt" http://127.0.0.1:18080/torrents` (тело = СЫРАЯ строка magnet, не JSON) |
| Статистика | `curl.exe -s -u $auth http://127.0.0.1:18080/torrents/{id}/stats/v1` |
| Stream/seek | `curl.exe -s -u $auth -r 0-1048575 -o part.bin http://127.0.0.1:18080/torrents/{id}/stream/{file_idx}` (206 + Range; сверка SHA256 с официальным HTTP-референсом) |
| Pause/Resume | `POST -u $auth /torrents/{id}/pause` и `POST -u $auth /torrents/{id}/start` |
| Rate-limit | `curl.exe -s -u $auth -X POST -H "Content-Type: application/json" --data "@limit.json" http://127.0.0.1:18080/torrents/limits` (`{"download_bps": N}`); снятие = `POST /torrents/limits` с телом `{}` |
| Fastresume | `kill -9` pid посреди загрузки → рестарт `serve` с теми же `--dir/--downloads` (восстановление без magnet и без rehash) |
| Фон | `& $adb -s <device> shell input keyevent 26` (экран выкл); состояние: `dumpsys power \| grep mWakefulness=`; жив ли процесс: `pidof rqbit-android-spike` |
| Завершение | `& $adb -s <device> shell 'kill -15 <pid>'` (SIGTERM → `session.stop()` с flush session-state) |

## 5. Замечания

- `mWakefulness=Dozing` фиксирует низкопотребляющее состояние с выключенным
  экраном; device-idle-режим (`isDeviceIdleMode()`) — отдельное состояние,
  в Фазе 3 не измерялся (см. отчёт Фазы 3, раздел 3.6, ограничение).
- DHT на Android требует явный `DhtPersistenceConfig.config_filename`
  (default резолвит home в read-only `/`) — учтено в spike `main.rs`.
- Для Фазы 4 (UniFFI/TurboModule): HTTP API со spike — только для device-проверок;
  в приложении движок вызывается через FFI напрямую, без публичного listener'а.
  Basic auth здесь закрывает exposure на тест-устройстве (CWE-306, CodeRabbit
  PR #24), а не является моделью доступа продакшена.
- Очистка после проверок: `& $adb -s <device> forward --remove tcp:18080`;
  данные на устройстве (`/data/local/tmp/rqbit-*`) — по решению владельца.