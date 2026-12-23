# Re-pairing при device_account_conflict — ТЗ (design)

Дата: 2026-12-23. Статус: DRAFT → на согласование владельцу.
Очередь: owner-report §5 item 1 («Pairing / ре-привязка при
device_account_conflict — отдельное ТЗ»). UAT-воспроизведение конфликта:
uat-report.md путь 12.

## 1. Intent и why

Общий TV: аккаунт A привязал устройство; позже на том же устройстве входит
аккаунт B → саморегистрация `/v1/devices/register` → **409
`device_account_conflict`** → sync отложен до ре-пейринга (ADR-030), Settings
показывает «Устройство привязано к другому аккаунту — требуется
перепривязка» — и **никакого пути действия нет**. Срез добавляет
клиентский re-pairing: конфликтное устройство запускает ADR-021 pairing,
второй залогиненный клиент одобряет его — устройство привязывается и sync
стартует. Бэкенд не изменяется.

## 2. Текущее состояние (recon, верифицировано по коду)

- **Бэкенд (ADR-021, реализован):** `POST /v1/pairing/start`,
  `GET /v1/pairing/preview` (pre-approval lookup по userCode; сессия +
  rate limit), `POST /v1/pairing/approve` (требует валидную сессию;
  принимает `pairingId` из свежего preview — «путь ручного кода», вариант
  D; привязывает живой профиль одобрившего аккаунта), `POST
  /v1/pairing/{pairingId}/cancel`, `GET /v1/pairing/{pairingId}` (poll TV,
  1-2 с), `GET /v1/devices`, `DELETE /v1/devices/{deviceId}`.
- **ADR-031 D3 (путь 2):** `Approve` привязывает новый живой профиль и
  выдаёт НОВУЮ пару device+token; старое устройство/токен approve НЕ
  отзывает — отзыв только через `DELETE /v1/devices/{deviceId}`.
- **ADR-021 security:** TTL 2-5 мин, одноразовый userCode + quarantine
  (~15 мин), preview-to-pairingId биндинг, rate limit, аудит;
  `deviceToken` — отдельный revocable sync-скоуп токен.
- **Клиент сегодня:** 409 → `DeviceRegistrationError` → registrationError
  (backend.ts:92-110, ensureDeviceRegistered) → sync deferred
  (userDataSync gate) → Settings `deviceConflict` статус. Пейринг-клиента
  в клиенте нет; `deviceToken` хранится (device-token path) —
  верифицировать хранилище при реализации.

## 3. Решения (владелец, 2026-12-23 — все рекомендации приняты)

| Q | Решение |
|---|---------|
| Q1 | **A**: pairing-flow; привязка A остаётся до ручного отзыва (ADR-031 D3.2 — согласовано); бэкенд не трогаем |
| Q2 | **A**: точка входа — Settings, карточка конфликта |
| Q3 | **A**: TV — QR на экране (`omp://pair?v=1&id=…&code=…&api=…`, ADR-021) + пуллинг 1-2 с |
| Q4 | **A**: desktop/mobile — числовой код текстом (ввод на другом устройстве) |
| Q5 | **A**: companion-UI одобрения В СОСТАВЕ среза (Settings-блок: ввод userCode → preview → Одобрить/Отклонить) |
| Q6 | **A**: после успешного poll — автоматически `ensureDeviceRegistered()` + старт sync + статус «Готово» |
| Q7 | **A**: TTL по ADR-021; «Код истёк → Обновить» + «Отмена»; пуллинг 1-2 с |
| Q8 | **A**: локальная БД старого аккаунта остаётся (recovery при следующем входе A) — без удаления |
| Q9 | **A**: срез — только клиент (TV re-pairing + desktop/mobile код + companion-одобрение); бэкенд и Devices-список — вне среза |
| Q10 | **A**: unit + интеграция с реальным бэкендом (образец: UAT 2026-12-23); реальные TV — device-фаза |

Рассмотренные альтернативы: device-side identity reset (B — отвергнут:
ломает ADR-030 per-install инвариант, CodeRabbit rollback-hazard, мусор в
devices); бэкенд-отзыв в approve (C — против контракта ADR-031 D3).

## 4. Дизайн

### 4.1 Состав (клиент-only)

1. **Pairing-клиент** — новый модуль `apps/client/src/services/pairingClient.ts`
   (по образцу authClient; XHR, Chromium 53-safe, bare `XMLHttpRequest`,
   fail-safe ошибки, никаких новых зависимостей):
   - `startPairing(): Promise<{ pairingId, userCode, expiresAt }>` →
     POST /v1/pairing/start (deviceName/platform самоотчёт — ADR-021 known
     limitation, принят с митигациями);
   - `preview(userCode): Promise<PairingPreview>` → GET /v1/pairing/preview
     (требует session — одобряющая сторона);
   - `approve(pairingId): Promise<void>` → POST /v1/pairing/approve
     (профиль одобрившего аккаунта — активный/дефолтный, верифицировать
     контракт handler.go при реализации);
   - `poll(pairingId): Promise<{ status }>` → GET /v1/pairing/{pairingId}
     (approved/expired/pending; интервал 1-2 с, bounded общий тайм-аут);
   - `cancel(pairingId): Promise<void>`.
2. **TV re-pairing UI** (Settings, карточка конфликта):
   - кнопка «Перепривязать устройство» (класс `omp-login__button`, d-pad
     доступна через formFocus — тот же контракт, что у остальных кнопок);
   - экран пейринга: QR (`omp://pair?…`) + числовой userCode текстом
     (резервный путь вариант D), статус пуллинга, «Отмена», по TTL —
     «Код истёк — Обновить»;
   - **QR-энкодер**: БЕЗ новых зависимостей — минимальный pure-TS QR
     encoder (byte mode, ECC L, auto version) → отрисовка в таблицу
     (`<table>` из чёрных/белых ячеек; canvas в Chromium 53 работает, но
     table проще и детерминированнее). Spike-задача: если энкодер
     раздувается — fallback на «только код» с пометкой в отчёте
     (решение не блокирует остальной срез).
   - poll успех → статус «Устройство перепривязано» → авто
     `ensureDeviceRegistered()` → registration 200 → sync стартует
     (существующий gate), статус «Готово».
3. **Desktop/mobile re-pairing UI**: тот же экран пейринга, вместо QR —
   крупный userCode текстом («Введите код на другом устройстве, где вы
   залогинены»).
4. **Companion-UI одобрения** (Settings на desktop/mobile, блок «Входящий
   запрос пейринга»): поле userCode → `preview(userCode)` → показать
   deviceName/platform (ADR-021: preview — единственный источник полей
   устройства) → «Одобрить» (approve) / «Отклонить» (cancel). Блок виден
   только залогиненным; rate limit ошибки — в существующем стиле.
5. **i18n**: новые ключи ru/en одним изменением (паритет-тест): re-pairing
   кнопка/статусы/подсказки/companion-блок (точный список — в плане).
6. **Chromium 53**: только существующие API + polyfills; список токенов
   chromium53-api-guard расширяется при необходимости; `.then`-цепочки;
   без async/await в app-коде; новый CSS — токены (surface/radius/40px).

### 4.2 Потоки

- **TV (конфликт):** Settings → «Перепривязать» → start → QR+код →
  (одобрение на другом клиенте) → poll approved → новый deviceToken →
  ensureDeviceRegistered → sync стартует → «Готово». Отмена/истечение →
  назад в Settings (статус конфликта остаётся).
- **Одобряющая сторона (desktop/mobile, залогинена):** Settings →
  «Входящий запрос пейринга» → ввод userCode → preview (имя/платформа) →
  Одобрить → «Устройство привязано». Отклонить → cancel.
- **Безопасность:** весь existing ADR-021 набор (TTL/quarantine/preview-
  binding/rate limit/аудит) — без изменений; QR не содержит секретов;
  deviceToken не логируется; ошибки — без персональных данных.

### 4.3 Non-goals / anti-goals

- Бэкенд не изменяется; Devices-список/отзыв UI — отдельный срез.
- Привязка аккаунта A не трогается (ADR-031 D3.2; «мёртвое устройство» до
  ручного DELETE — принятый контракт).
- Никаких новых npm-зависимостей (QR-энкодер — собственный минимальный).
- Реальные TV — device-фаза.

### 4.4 Ограничения/риски

- QR-энкодер — единственный содержательно новый код (спайк в начале
  задачи; fallback «только код» — решение не блокирует срез).
- Профиль одобрения: активный/дефолтный профиль одобрившего аккаунта —
  сверить точную семантику handler.go approve до реализации (задача
  верификации контракта, не дизайна).
- Пуллинг на TV: bounded общий тайм-аут (например 5 мин) + отмена —
  бесконечного фонового цикла нет.
- Устройство после re-pairing остаётся тем же per-install device-id
  (ADR-030 инвариант сохраняется: token ротируется pairing-потоком).

### 4.5 Verification (среза)

- unit: pairingClient (fail-safe, тайм-ауты, TTL, отмена), QR-энкодер
  (известные векторы: fixture-матрицы спецификации QR), UI-флоу —
  typecheck/build (owner decision: без DOM-тестов).
- интеграция: реальный бэкенд + браузер по образцу UAT 2026-12-23:
  конфликт → re-pairing TV (mobile-эмуляция) → одобрение со второго
  клиента → registration 200 → sync push; отмена; истечение TTL;
  rate-limit ветка.
- реальные TV — device-фаза.

## 5. Related Documents

ADR-021 (pairing), ADR-030 (conflict/device-id), ADR-031 D3 (approve/revoke
контракт), `06-Backend/User Data and Sync.md` (контракты), uat-report.md
(путь 12), owner-report §5.
