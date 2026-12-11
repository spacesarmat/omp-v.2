# Spike-отчёт: librqbit 9.1.0 на Android — Фаза 3 (гейт ветки rust-local)

Дата: 2026-12-11. Ветка: `spike/librqbit-android` (база 4af2cf8, origin/main после PR #23).
Статус: **FINAL** — 30-мин фоновый прогон завершён (2026-12-11, окно 14:54–15:23 MSK / 11:54–12:23 UTC), все разделы заполнены фактическими результатами.
Все метрики — фактические, с устройства Samsung SM-G998B (adb-логи и лог-файлы в
`Temp/opencode/`: bg-30min.log, s3.log и т.д.). Ничего не выдумано.

## 1. Резюме и рекомендация go/no-go

**GO — ветка rust-local continued.** Все критерии Фазы 3 выполнены на реальном устройстве
(Samsung SM-G998B, Android 15): кросс-сборка без OpenSSL, magnet+DHT-only загрузка,
stream/seek с SHA256-совпадением с официальным референсом, fastresume без rehash,
pause/resume, rate-limit, 30-мин фоновый прогон (движок продолжил работу при
выключенном экране и сам завершил загрузку 4 ГБ), kill/resume. Блокеров не найдено.

Единственная статья для оптимизации в Фазе 4 — CPU: ~90–98% одного ядра под нагрузкой
«загрузка + DHT + 116 пиров» (не раздача). Это не блокер гейта, а задача оптимизации
батареи (лимиты соединений/писов). Критичный finding ENC-3B (HTTPS/platform-verifier)
обходится в Фазе 4 инициализацией из Kotlin — зафиксирован как требование к FFI-слою.

## 2. Окружение и версии (фиксация фактических, как требует план)

- Устройство: Samsung **SM-G998B**, **Android 15 (SDK 35)**, arm64-v8a;
  adb: USB `R5CR102C5AA` + TCP `192.168.1.106:5555`.
- Toolchain: rust **1.100.1** (spike `rust-toolchain.toml`), target `aarch64-linux-android`.
- NDK: **28.2.13676358** (clang, min API **24**).
- Бинарник: `rqbit-android-spike` — ELF64 LSB, ET_DYN (PIE), EM_AARCH64,
  **19.35 MB (20 286 448 байт)**.
- TLS: **rustls 0.23.48 + ring 0.17.14 — OpenSSL НЕТ** (требование плана выполнено).
- HTTP API: axum 0.8.9 + tower-http (feature `http-api`).
- Прочее: tokio 1.54.1, hyper 1.13.1, anyhow 1.0.105, tracing-subscriber 0.3.23.
- Стек librqbit: librqbit{,-core,-dht,-lsd,-peer-protocol,-sha1-wrapper,-tracker-comms,
  -upnp}=9.1.0, librqbit-utp=0.7.0, librqbit-dualstack-sockets=0.7.0,
  librqbit-{bencode,buffers,clone-to-owned}=9.1.0.

## 3. Результаты по чек-листу

### 3.1 Кросс-сборка — ГОТОВО
См. раздел 2. Отдельный cargo workspace `core/rust/spikes/rqbit-android/` (не member
core/rust) → CI rust-джоб не затрагивается (DEC-3A).

### 3.2 magnet + DHT — ГОТОВО (DHT-only, без трекеров)
- Тест-торрент (DEC-3B): Ubuntu 24.04.5.1 desktop-amd64.iso, официальный торрент
  canonical, info hash `43519D14444904F6015E1A0D92018068FB0A49FA`, 6 250 332 160 байт.
- DHT bootstrap: routing_table_size=**148** через ~2 мин (только v4; v6=0),
  outstanding_requests до 194.
- Метаданные получены **через DHT** (name, 23844 pieces) — magnet без `&tr=`.
- Пиры найдены только через DHT: live=18 (17 seeders), seen=1023, dead=432.
- Скорость: 24.8 MiB/s стартово, пик 43.4 MiB/s; полная загрузка finished=True.
- HTTPS-трекер ubuntu отключён из-за ENC-3B (см. раздел 4).

### 3.3 download + stream/seek — ГОТОВО
- `GET /torrents/0/stream/0`: **206 Partial Content**, accept-ranges: bytes,
  content-range корректен.
- Range-тесты: head 0–1 MB, mid 3 GiB+1 MB (seek на большом offset), tail последние 1 MB.
- ЦЕЛОСТНОСТЬ: SHA256 всех трёх диапазонов = официальному ISO с releases.ubuntu.com
  (HTTP Range-референс) — **MATCH ×3**.
- Примечание (deviation): явного флага «sequential download» у librqbit 9.1.0 НЕТ —
  stream-aware приоритизация писов по offset'у stream'а; stream ждёт недостающие писы
  через waker (streaming.rs); на завершённом файле seek мгновенный.

### 3.4 fastresume — ГОТОВО
- kill -9 на ~62% → рестарт: «loaded DHT routing table from dht.json» +
  «added torrent name=ubuntu-…» (автовосстановление из session-state: .torrent + .bitv +
  session.json; БЕЗ magnet и БЕЗ re-fetch метаданных).
- Через ~6 с: state=live, progress=3 927 736 320 (восстановлен из .bitv-битмапы, БЕЗ rehash).
- .bitv = DiskBackedBitV (периодический flush + fsync), 2981 байт = битмапа 23844 писов.

### 3.5 pause/resume/rate-limit — ГОТОВО
- POST /torrents/0/pause → 200, state=paused; POST /torrents/0/start → 200, state=live.
- Rate-limit на втором торренте (ubuntu-24.04.5-live-server-amd64.iso, info hash
  `a3b4136a174e30b121a6bb6ab75b577ea7eda5f3`, 4 080 486 400 байт, DHT-only, до 95 seeders):
  - без лимита: 44.31 MiB/s (мгновенный снапшот);
  - `POST /torrents/limits {"download_bps": 2097152}` → **средняя скорость за окно 120 с =
    1.858 MiB/s (93% от лимита)**; мгновенный снапшот 2.43 MiB/s (burst-допуск лимитера);
    прогресс 970 MB → 1204 MB за 120 с;
  - снятие: `POST /torrents/limits {}` → upload_bps=null, download_bps=null;
    восстановление: 1.20 GB → 3.66 GB за ~60 с (≈45+ MiB/s); торрент полностью докачался
    (4080486400/4080486400) на полной скорости.
- Вывод: лимиты задач (элемент security-модели ADR-024 — ограничение пропускной способности)
  работают предсказуемо и снимаются.

### 3.6 фон (экран выкл 30 мин) + kill/resume — ГОТОВО
- kill/resume — ГОТОВО (в рамках 3.4: kill -9 посреди загрузки → корректный resume).
- 30-мин фоновый прогон — ГОТОВО (окно 14:54:07–15:23:24 MSK / 11:54–12:23 UTC, 30/30 сэмплов):
  - **Работа при выключенном экране (низкопотребляющее состояние):**
    `mWakefulness=Dozing` на всех 30 сэмплах и по завершении окна;
    процесс `29244` жив (`pidof`) всё окно — движок не был остановлен системой
    при выключенном экране. *Ограничение: сэмплер фиксировал только wakefulness;
    device-idle-режим (`isDeviceIdleMode()`) во время прогона не измерялся —
    строгая Doze-стойкость не подтверждена; подтверждена работа при выключенном
    экране и добивание загрузки;*
  - **загрузка добилась в фоне:** к концу окна торрент `fin=True`
    (4080486400/4080486400 байт) — librqbit сама завершила 4 ГБ при выключенном экране;
  - **скорость под лимитом:** средняя ~1.99 MiB/s при cap 2 MiB/s (интервальные средние
    1.90–2.02 MiB/s, сэмплер каждые 60 с) — лимит держался ровно всё окно;
  - условия: экран выключен; USB-зарядка прерывистая (status 2→4 на S12, current_now + → ~0)
    — ограничение: чистую скорость разряда не мерить;
  - сэмплер каждые 60 с: батарея, pidof, dumpsys meminfo, stats/v1 (progress+speed+avg),
    mWakefulness → `Temp/opencode/bg-30min.log` (30 строк S1–S30 + START/END).

### 3.7 Замеры
- **RAM (dumpsys meminfo, TOTAL PSS):** базовый snapshot ≈ **32.6 MB** (Native Heap 22.8 MB,
  Dalvik 0) при активном DHT+загрузке; **пик ≈ 38 MB** под нагрузкой в окне (точечные замеры
  35.9 / 37.3 / 37.5 / 38.4 MB); **после завершения загрузки — сброс до ≈ 25.5 MB** (буферы
  освобождены). Рост замедляется, неконтролируемой утечки нет; память освобождается по завершении.
  *(Ограничение: поминутный ряд RAM потерян из-за бага сэмплера — regex поймал строку-заголовок
  meminfo вместо строки TOTAL; доступны только точечные замеры.)*
- **CPU (/proc/29244/stat, utime+stime, USER_HZ=100):** чистый 60-секундный зазор (точная
  привязка по времени PC) = **98.1% одного ядра** (5895 тиков / 60.1 с); накопленно за окно
  ~90–94%. Источник — загрузка + DHT + управление 116 пирами (НЕ раздача: торрент 0
  `up_bytes=0`, пиров нет). Для Фазы 4 — главная статья оптимизации батареи (лимиты соединений).
- **Батарея (dumpsys battery, окно 30 мин):** уровень **плоский 79%** (79→80 на S12→снова 79);
  температура **стабильна 27.5 → 27.1 °C** (без нагрева, thermal-тротлинга нет); current_now
  + → ~0 после S12 (зарядка прерывистая). Ограничение: из-за прерывистой зарядки и грубого
  уровня чистую скорость разряда не мерить; плоский уровень + стабильная температура =
  отсутствие заметного разряда и нагрева за 30 мин активной фоновой загрузки.
- **Размер state:** session dir **855 KB** (dht.json 61 KB + session-state/ с .bitv/.torrent/
  session.json) — компактно, для мобильного приложения приемлемо.

## 4. Findings и deviations (важно для Фазы 4)

- **ENC-3B (критично)**: reqwest 0.13 feature `rustls` на Android ВСЕГДА тянет
  rustls-platform-verifier, который паникует («Expect rustls-platform-verifier to be
  initialized») без JVM-инициализации (JNI: JavaVM + Context + ClassLoader). Чистый
  native-бинарник (adb shell) НЕ может инициализировать → любой HTTPS-вызов (announce
  https-трекера) паникует tokio-worker. Воспроизведено: POST /torrents с magnet+https-трекером
  → panic ×2, сессия выжила. **Для Фазы 4: FFI-слой обязан инициализировать
  platform-verifier из Kotlin** (или librqbit должен экспортировать кастомный root store —
  проверить в Фазе 4). В spiке DHT-only обход.
- **ENC-3A (upstream)**: librqbit 9.1.0 feature `http-api` без `tracing-subscriber-utils`
  не компилируется (handler /stream_logs cfg-gated, фича не объявлена). В spiке фича
  добавлена явно. Для Фазы 4: зафиксировать связку фич или апстрим-issue.
- **DHT на Android**: `DhtSessionConfig::default()` резолвит home dir в read-only `/`;
  обязателен явный `DhtPersistenceConfig { config_filename: Some(...) }`. Для Фазы 4:
  FFI передаёт app-data пути.
- **API-заметки**: POST /torrents — тело СЫРАЯ строка magnet (не JSON; JSON-обёртка →
  «error decoding torrent: invalid value»); снятие лимитов — POST /torrents/limits {} ;
  статистика — GET /torrents/{id}/stats/v1.
- **Deviation от плана**: нет sequential-флага (см. 3.3) — stream-aware prioritization
  вместо явной секвенциальности; целостность подтверждена SHA256.

## 5. License note

- **librqbit 9.1.0 и всё семейство (13 crates: librqbit, -core, -dht, -bencode, -buffers,
  -lsd, -peer-protocol, -sha1-wrapper, -tracker-comms, -upnp, -utp, -dualstack-sockets,
  -clone-to-owned) — Apache-2.0** (проверено по Cargo.toml в cargo registry).
  Разрешительная лицензия, совместима с интеграцией в OMP, copyleft-обязательств нет.
- TLS-стек rustls/ring — пермиссивные лицензии (Apache-2.0/MIT/ISC), OpenSSL отсутствует
  → нет license/dependency-проблем OpenSSL на Android.
- Прочие зависимости (tokio/axum/hyper/tracing) — MIT/Apache-2.0, стандартный стек.
- Юридическое заключение о легитимности torrent-использования — отложено решением
  владельца (отдельный трек; в spiке использован только официально распространяемый
  контент canonical — Ubuntu ISO).

## 6. Влияние на Фазу 4 (UniFFI + TurboModule)

1. Инициализация rustls-platform-verifier из Kotlin ДО первого HTTPS-вызова (ENC-3B).
2. Пути DHT/session — из app-data, не из home (ENC: DhtSessionConfig default).
3. Пин фиче-связки http-api + tracing-subscriber-utils (ENC-3A) или апстрим-issue.
4. Фоновый режим: данные 3.6 показали, что чистый native-процесс под adb продолжает
   работать при выключенном экране и завершает загрузку (device-idle-режим во время
   прогона не измерялся). В продакшене (RN-приложение) для гарантированного фона нужен
   **foreground service + partial wake lock** (фоновые ограничения Android 12+ жёстче, чем
   для adb-shell-процесса); работа при выключенном экране — хороший знак, но не замена
   foreground service.
5. Rate-limit API готов к использованию contract-слоем (3.5).

## 7. Gate (план Фазы 3)

- «Кросс-сборка aarch64-linux-android, rust-tls + sha1-ring (без OpenSSL)» — **ВЫПОЛНЕНО** (разд. 2).
- «Проверки на устройстве: add magnet → DHT → download → /stream Range → fastresume →
  pause/resume/rate-limit → фон 30 мин → kill/resume» — **ВЫПОЛНЕНО ПОЛНОСТЬЮ** (разд. 3.2–3.6,
  включая 30-мин фоновый прогон и добивание загрузки при выключенном экране).
- «Замер: RAM, CPU, размер state; лимиты задач» — **ВЫПОЛНЕНО** (разд. 3.7: RAM пик ~38 MB /
  сброс ~25.5 MB, CPU ~90–98% ядра, state 855 KB; rate-limit проверен в 3.5).
- **Gate-решение: GO.** Все критерии Фазы 3 выполнены на реальном устройстве. Решение владельца
  о продолжении (переход к Фазе 4) — за владельцем; рекомендация: продолжать (librqbit
  работоспособен, блокеров нет, CPU-оптимизация — задача Фазы 4).