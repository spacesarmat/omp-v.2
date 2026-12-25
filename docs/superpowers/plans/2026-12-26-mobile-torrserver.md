# Mobile TorrServer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Рабочая TorrServer-логика mobile-приложения: discovery (мост + нативный mDNS), backend-auth, креды через secure storage, привязка к WiFi с авто-переключением, пропуск экрана при выбранном+достижимом источнике.

**Architecture:** Чистая логика (гейт, привязки, model, auth-client) — в `apps/mobile/src/services/*` под vitest; нативные способности (mDNS, SSID, Keystore, TLS) — TurboModule-обёртки за JS-интерфейсами; UI — расширение `TorrServerScreen` + App.tsx. Переиспользование `@omp/torrserver` (DiscoveryService, BackendInstancesProvider, HttpCandidateProber, TorrServerSourceStore, SecureTransport) по образцу `apps/client/src/services/torrserverDiscovery.ts`.

**Tech Stack:** React Native 0.89 / React 19.3, TypeScript strict, vitest (добавляется в mobile), Kotlin TurboModules, `@omp/torrserver`, `@omp/engine-manager`.

**Spec:** `docs/superpowers/specs/2026-12-26-mobile-torrserver-design.md`

## Global Constraints

- RN 0.89 / React 19.3; mobile НЕ подчиняется Chromium-53 baseline (это правило web-клиента) — async/await разрешён.
- ADR-018 Security: creds никогда автоматически; выбор источника только явно; self-signed — только после явного подтверждения fingerprint; секреты только в secure storage (`secretRef` в источниках).
- i18n: все строки UI — ru/en ключи (паттерн client i18n; parity-тест обязателен для новых ключей).
- Без постоянного фонового скана (ADR-018); авто-действие одно — переключение по привязке при смене сети.
- Новые зависимости — только через Dependency Control шаг (активность, RN 0.89-совместимость, лицензия); fallback — деградация без поломки (ручной URL работает всегда).
- Не менять `modules/torrserver` публичные контракты без необходимости; ранг нативного mDNS = существующий `'mdns'` (дедупликация работает).
- Commit/push — только с разрешения владельца (правило репо); в задачах коммит-шаги выполняются в рамках разрешённой execution-сессии.
- Проверки на реальных устройствах (S21, adb `%LOCALAPPDATA%\Android\Sdk\platform-tools\adb.exe`, package `com.omp.mobile`) отмечать отдельно от авто-проверок.

## Review Focus

- Отказ location-разрешения (SSID недоступен) → привязки выключены, выбор/manual работают; тест: `applyNetworkChange`/gate при `ssid === null`.
- Mobile без backend-сессии → BackendInstancesProvider no-op (bearer обязателен), discovery работает через manual/нативный mDNS; тест: wiring без токена.
- Смена сети на «пустую» (нет привязки/недостижим) → экран TorrServer, playback не стартует; тест: gate + `applyNetworkChange`.
- Секрет не утекает в persistence/AsyncStorage → в store пишутся только `secretRef`; тест: `TorrServerSourceStore` + mobile persistence fake.
- Сетевой флаппинг (быстрые смены SSID) → дебаунс, одно авто-переключение; тест: debounce в `applyNetworkChange`.
- Активный источник мёртв, но локальный движок healthy → Home (гейт по ИЛИ условию из спеки §6); тест: gate.

---

### Task 1: Тест-инфраструктура mobile (vitest)

**Files:**
- Create: `apps/mobile/vitest.config.ts`
- Modify: `apps/mobile/package.json` (script `"test": "vitest run"`)
- Test: `apps/mobile/src/services/sanity.test.ts`

**Interfaces:**
- Produces: запускаемый `pnpm --filter @omp/mobile test` (root `pnpm test` подхватит через workspace).

- [ ] **Step 1:** Создать `vitest.config.ts` по образцу `apps/client/vitest.config.ts` (environment: node; include `src/**/*.test.ts`).
- [ ] **Step 2:** Добавить script `test` в `apps/mobile/package.json`.
- [ ] **Step 3:** Написать `sanity.test.ts` (assert `1 + 1 === 2`), run `pnpm --filter @omp/mobile test` → PASS.
- [ ] **Step 4:** Commit: `test(mobile): add vitest infrastructure`.

### Task 2: Network bindings model (SSID → sourceId)

**Files:**
- Create: `apps/mobile/src/services/networkBindings.ts`
- Test: `apps/mobile/src/services/networkBindings.test.ts`

**Interfaces:**
- Produces:
  - `const NETWORK_BINDINGS_KEY = 'omp.torrserver.network-bindings.v1'`
  - `createNetworkBindings(storage: StorageLike): NetworkBindings`
  - `NetworkBindings`: `bind(ssid: string, sourceId: string): Promise<void>`, `unbind(ssid: string): Promise<void>`, `getForSsid(ssid: string): Promise<string | undefined>`, `list(): Promise<Array<{ ssid: string; sourceId: string }>>`
  - `StorageLike` — тот же интерфейс, что `apps/client/src/services/torrserverPersistence.ts` (`getItem`/`setItem`).

- [ ] **Step 1:** Тесты (memory StorageLike): bind→getForSsid; replace на том же SSID; unbind; list сортировка по ssid; corrupt JSON → `{}` (не бросать).
- [ ] **Step 2:** run → FAIL.
- [ ] **Step 3:** Реализация (parse/serialize `{ [ssid]: sourceId }`).
- [ ] **Step 4:** run → PASS.
- [ ] **Step 5:** Commit: `feat(mobile): network bindings store (SSID to source)`.

### Task 3: Список источников экрана (model)

**Files:**
- Create: `apps/mobile/src/services/torrserverListModel.ts`
- Test: `apps/mobile/src/services/torrserverListModel.test.ts`

**Interfaces:**
- Consumes: `TorrServerSource` из `@omp/torrserver`.
- Produces: `buildTorrServerRows(sources: TorrServerSource[], activeId: string | null, statuses: Record<string, 'ok'|'auth_required'|'self_signed'|'unreachable'|'probing'>): TorrServerRow[]`, где `TorrServerRow = { sourceId, title, subtitle, kindLabelKey, statusKey, isActive, isRemovable }`. Сортировка: active → ok → прочие; special-запись локального движка добавляется отдельно (Task 15).

- [ ] **Step 1:** Тесты: сортировка; isActive по activeId; статус-ключи; пустой список → [].
- [ ] **Step 2-4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit: `feat(mobile): torrserver list model`.

### Task 4: Гейт экрана TorrServer (pure)

**Files:**
- Create: `apps/mobile/src/services/torrserverGate.ts`
- Test: `apps/mobile/src/services/torrserverGate.test.ts`

**Interfaces:**
- Consumes: результат пробы `ProbeResult = { reachable: boolean }`, состояние движка `LocalEngineState = { enabled: boolean; healthy: boolean }`, `activeSource: TorrServerSource | undefined`.
- Produces: `decideGate(input: { activeSource?: TorrServerSource; probe?: ProbeResult; localEngine: LocalEngineState }): 'home' | 'screen'` — `'home'` iff (`activeSource` задан И `probe.reachable`) ИЛИ (`localEngine.enabled && localEngine.healthy`); иначе `'screen'`. `probe === undefined` → `'screen'`.
- Стартовое решение (едино для Task 4 и Task 16, спека §6): активный source задан → **сразу Home** (оптимистичный вход, проба не блокирует первый кадр); проба завершена → `decideGate` с результатом пробы: unreachable → показать экран TorrServer. Активного source нет → `decideGate` (engine healthy → Home, иначе экран).

- [ ] **Step 1:** Тесты: active+ok→home; active+unreachable→screen; нет active, engine healthy→home; engine unhealthy→screen; probe undefined→screen; оба условия→home; **стартовый сценарий** (active задан, probe undefined): Task 16 App использует оптимистичный вход по спеке §6, `decideGate` — только для пере-решения после пробы.
- [ ] **Step 2-4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit: `feat(mobile): torrserver screen gate logic`.

### Task 5: Backend-auth client (baseUrl + email login)

**Files:**
- Create: `apps/mobile/src/services/backendAuth.ts`
- Test: `apps/mobile/src/services/backendAuth.test.ts`

**Interfaces:**
- Consumes: эндпоинты как в `apps/client/src/auth/authClient.ts`: `POST /v1/auth/email/code`, `POST /v1/auth/email/verify` (fetch, JSON); коды ошибок `invalid_email|invalid_code|code_expired|rate_limited|NETWORK_ERROR|BAD_RESPONSE|HTTP`.
- Produces:
  - `const BACKEND_BASE_URL_KEY = 'omp.backend.baseUrl.v1'` (baseUrl — не секрет, StorageLike), `const SESSION_SECRET_REF = 'omp.backend.session'` (session token — **только SecretStore**, ADR-023 §4: mobile tokens в Keychain/Keystore)
  - `createBackendAuth(storage: StorageLike, secrets: SecretStore, fetchFn?: typeof fetch): BackendAuth`
  - `BackendAuth`: `getBaseUrl(): string | null`, `setBaseUrl(url: string): Promise<void>`, `requestEmailCode(email: string): Promise<void>`, `verifyEmailCode(email: string, code: string): Promise<Session>` (`Session = { token: string; accountId?: string }`; token кладётся в `secrets` под `SESSION_SECRET_REF`, не в `storage`), `init(): Promise<void>` (загружает session из SecretStore в память), `getSession(): Session | null` (синхронный доступ для provider token-геттера), `logout(): Promise<void>` (delete ref + память).
  - URL-нормализация: trim, без trailing slash; невалидный URL → reject `Error('invalid_url')`.
  - В тестах — memory `SecretStore`; боевая Keystore-реализация — Task 8 (Dependency Control), wiring — Task 13.

- [ ] **Step 1:** Тесты с fetch-mock: code→verify→session в SecretStore; **токен НЕ попадает в StorageLike** (проверка: fake storage пуст); ошибка invalid_code типизирована; baseUrl persist; без baseUrl request rejects; logout чистит ref.
- [ ] **Step 2-4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit: `feat(mobile): backend auth client (email login)`.

### Task 6: Discovery wiring (mobile)

**Files:**
- Create: `apps/mobile/src/services/torrserverDiscovery.ts`
- Test: `apps/mobile/src/services/torrserverDiscovery.test.ts`

**Interfaces:**
- Consumes: `DiscoveryService`, `BackendInstancesProvider`, `HttpCandidateProber`, `TorrServerSourceStore` из `@omp/torrserver`; `BackendAuth.getSession()` (Task 5); `createTorrServerSourcePersistence`-образец из `apps/client/src/services/torrserverPersistence.ts` (AsyncStorage-версия); memory `SecretStore` (временно; Task 13 заменит).
- Produces: `createMobileTorrServerDiscovery(deps: { auth: BackendAuth; storage: StorageLike; extraProviders?: DiscoveryProvider[] }): MobileDiscovery` c методами как client-версия: `refresh()`, `addManual(input)`, `remove(id)`, `select(id)`, `getActive()`, `probeAll(): Promise<Record<string, ProbeResult>>` (статусы для model), `store`, `service`. BackendInstancesProvider строится с `token: () => auth.getSession()?.token ?? null` (no-op без токена — контракт модуля); App вызывает `auth.init()` до wiring.

- [ ] **Step 1:** Тесты (fake fetcher/transport): refresh собирает sources из backend-провайдера + manual; без токена провайдер пропускается (refresh не падает); select persist activeId; probeAll возвращает статусы по /echo-mock.
- [ ] **Step 2-4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit: `feat(mobile): torrserver discovery wiring`.

### Task 7: Смена сети — pure-логика переключения

**Files:**
- Create: `apps/mobile/src/services/networkSwitch.ts`
- Test: `apps/mobile/src/services/networkSwitch.test.ts`

**Interfaces:**
- Consumes: `NetworkBindings` (Task 2), `MobileDiscovery.getActive()` (Task 6), prober.
- Produces:
  - `type SwitchAction = { kind: 'auto-switch'; sourceId: string } | { kind: 'show-screen' } | { kind: 'keep' }`
  - `resolveNetworkSwitch(input: { ssid: string | null; bindings: NetworkBindings; discovery: Pick<MobileDiscovery,'getActive'|'probeAll'> }): Promise<SwitchAction>`: `ssid === null` → `show-screen`; нет привязки → `show-screen`; привязка есть и `probeAll()[sourceId].reachable` → `auto-switch`; иначе `show-screen`.
  - `createSwitchDebouncer(ms: number): (run: () => Promise<void>) => void` — debounce для флаппинга (тест: 3 вызова за окно → 1 исполнение).

- [ ] **Step 1:** Тесты: все ветки SwitchAction; debounce; ssid null.
- [ ] **Step 2-4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit: `feat(mobile): network switch resolution + debounce`.

### Task 8: Secure storage (Dependency Control → Keystore)

**Files:**
- Create: `apps/mobile/src/platform/secureStore.ts`
- Test: `apps/mobile/src/platform/secureStore.test.ts`
- Modify: `apps/mobile/package.json` (зависимость по итогу Dependency Control)

**Interfaces:**
- Produces: `createSecureSecretStore(): Promise<SecretStore>` (`SecretStore` из `@omp/torrserver`) — Android Keystore через выбранную библиотеку или нативный модуль.

- [ ] **Step 1 (Dependency Control):** проверить кандидатов (`react-native-keychain` и аналог): последний релиз, RN 0.89/React 19 совместимость, лицензия, активность (npm view + GitHub); решение записать в заголовок файла. Если ни один не подходит — нативный TurboModule `OmpSecureStore` (Kotlin, Keystore) с тем же JS-поверхностью.
- [ ] **Step 2:** Тесты (mock платформы): put→get; delete; get неизвестного ref → undefined.
- [ ] **Step 3-4:** FAIL → implement → PASS.
- [ ] **Step 5:** Wire в Task 6 wiring (замена memory store) + smoke на S21 (put/get после рестарта приложения).
- [ ] **Step 6:** Commit: `feat(mobile): secure secret store (Keystore)`.

### Task 9: Нативный mDNS-провайдер (NsdManager)

**Files:**
- Create: `apps/mobile/android/app/src/main/java/com/omp/mobile/OmpNsdModule.kt` (+ `OmpNsdSpec.ts` TurboModule spec)
- Create: `apps/mobile/src/platform/nsd.ts` (JS-обёртка: `createNsdProvider(): DiscoveryProvider`)
- Test: `apps/mobile/src/platform/nsd.test.ts` (JS-логика с mock NativeModule)

**Interfaces:**
- Produces: `createNsdProvider(): DiscoveryProvider` — browse `_torrserver._tcp`, emits `DiscoveredInstance` (`source: 'mdns'`, host из resolve, port/httpsPort/version/path из TXT) — формат как в `@omp/torrserver` candidates; permissions: `NEARBY_WIFI_DEVICES` (Android 13+) в `AndroidManifest.xml` + runtime-request helper.

- [ ] **Step 1:** Kotlin-модуль: start/stop browse + resolve; TXT-парсинг (`version=`, `path=/`, `https=`) по фактам ADR-033.
- [ ] **Step 2:** JS-обёртка + тесты (mock NativeModule: emitted instances маппятся в DiscoveredInstance; stop очищает).
- [ ] **Step 3:** Runtime-permission flow (запрос NEARBY_WIFI_DEVICES; отказ → провайдер no-op, UI показывает подсказку).
- [ ] **Step 4:** Device smoke S21: TorrServer MatriX с `EnableBonjour` в LAN обнаружен (сигнал: источник в списке).
- [ ] **Step 5:** Commit: `feat(mobile): native mDNS discovery provider (NsdManager)`.

### Task 10: TLS fingerprint (Dependency Control → модуль)

**Files:**
- Create: `apps/mobile/src/platform/tlsFingerprint.ts` (+ нативный модуль/библиотека по итогу DC)
- Test: `apps/mobile/src/platform/tlsFingerprint.test.ts`

**Interfaces:**
- Produces:
  - `getPeerFingerprint(baseUrl: string): Promise<string | null>` (SHA-256 hex публичного ключа, null при plaintext/ошибке).
  - `createMobileHttpTransport(secrets: SecretStore, trust: FingerprintTrustStore): HttpTransport` — нативный HTTPS-транспорт для mobile: использует сохранённый `tlsFingerprint` источника (сверка с peer cert через TrustStore), **пропускает `Authorization`** (в отличие от client XHR, который его strips), возвращает `TlsInfo`. Без этого транспорт self-signed-вход не completes: UI-поток `self_signed` → показать fingerprint → «Доверять» → `store` пишет `tlsFingerprint` → **retry через этот transport**.
- Wiring: transport подаётся в `HttpCandidateProber` и `SecureTransport` mobile-wiring (Task 6/13 вместо fetch-дефолта).

- [ ] **Step 1 (Dependency Control):** кандидаты (ssl-pinning-библиотека с доступом к peer cert / нативный OkHttp-модуль); решение в заголовок файла.
- [ ] **Step 2:** Тесты (mock): fingerprint возвращается; plaintext → null; ошибка → null; **transport: trusted fingerprint → запрос проходит с Authorization; mismatch → fail-closed без cred**.
- [ ] **Step 3:** Device smoke S21: self-signed TorrServer → подтверждение → retry с cred проходит (тест retry-после-подтверждения).
- [ ] **Step 4:** Commit: `feat(mobile): TLS fingerprint confirmation`.

### Task 11: UI — список источников + manual + refresh

**Files:**
- Modify: `apps/mobile/src/ui/TorrServerScreen.tsx`
- Modify: `apps/mobile/src/i18n/*` (ключи ru/en)
- Test: `apps/mobile/src/services/torrserverListModel.test.ts` (расширение, Task 3)

**Interfaces:**
- Consumes: `MobileDiscovery` (Task 6), `buildTorrServerRows` (Task 3), `OmpButton/OmpInput` (`ui/components.tsx`).

- [ ] **Step 1:** Заменить demo-строки на реальные rows; кнопки Select/Remove/Refresh/Add manual работают через discovery; статусы из `probeAll()`.
- [ ] **Step 2:** i18n-ключи ru/en (+parity check).
- [ ] **Step 3:** typecheck/lint/test green.
- [ ] **Step 4:** Commit: `feat(mobile): torrserver screen real source list`.

### Task 12: UI — backend-auth секция

**Files:**
- Modify: `apps/mobile/src/ui/TorrServerScreen.tsx` (секция «Сервер OMP»: baseUrl + email login)
- Modify: i18n ключи

**Interfaces:** Consumes: `BackendAuth` (Task 5).

- [ ] **Step 1:** Форма baseUrl (сохранение), email → код → verify → session; состояние «не аутентифицирован» видно; ошибки типизированы (invalid_code и т.д.).
- [ ] **Step 2:** i18n ru/en.
- [ ] **Step 3:** typecheck/lint/test green.
- [ ] **Step 4:** Commit: `feat(mobile): backend auth section in TorrServer screen`.

### Task 13: UI — креды (AuthModal) + fingerprint подтверждение

**Files:**
- Modify: `apps/mobile/src/ui/AuthModal.tsx` (рабочий ввод)
- Modify: `apps/mobile/src/ui/TorrServerScreen.tsx` (поток self_signed → fingerprint)
- Modify: `apps/mobile/src/services/torrserverDiscovery.ts` (SecretStore → Task 8)

**Interfaces:** Consumes: `createSecureSecretStore()` (Task 8), `getPeerFingerprint` + `createMobileHttpTransport` (Task 10), `store` с creds API.

- [ ] **Step 1:** AuthModal: ввод user/password → store (secretRef); creds никогда в persistence (тест: fake persistence не видит пароль).
- [ ] **Step 2:** self_signed: показать fingerprint, «Доверять» → запись `tlsFingerprint` → retry через `createMobileHttpTransport` (trusted fingerprint + Authorization).
- [ ] **Step 3:** Device smoke S21: auth_required источник → ключ сохранён → playback-путь подключается.
- [ ] **Step 4:** Commit: `feat(mobile): credentials + fingerprint confirmation flows`.

### Task 14: UI — привязка к сети + авто-переключение

**Files:**
- Modify: `apps/mobile/src/ui/TorrServerScreen.tsx` (секция привязок)
- Create: `apps/mobile/src/platform/wifi.ts` (SSID listener: нативный модуль/lib по DC)
- Modify: `apps/mobile/src/app/App.tsx` (подписка на смену сети → `resolveNetworkSwitch` → auto-switch/select или показ экрана)

**Interfaces:** Consumes: `NetworkBindings` (Task 2), `resolveNetworkSwitch`+debouncer (Task 7), `MobileDiscovery.select` (Task 6).

- [ ] **Step 1:** DC + нативный WiFi-модуль (current SSID + change events; location-разрешение с объяснением; отказ → `ssid === null`).
- [ ] **Step 2:** UI: «Привязать к текущей сети» для активного источника; список привязок (SSID → источник), unbind.
- [ ] **Step 3:** App.tsx: на смене SSID → debounced `resolveNetworkSwitch`; `auto-switch` → `discovery.select`; `show-screen` → открыть экран TorrServer.
- [ ] **Step 4:** Device smoke S21: смена WiFi (тестовые SSID/гостевая сеть) → авто-переключение/экран по матрице Task 7.
- [ ] **Step 5:** Commit: `feat(mobile): WiFi binding and auto-switch`.

### Task 15: UI — запись «Локальный движок»

**Files:**
- Modify: `apps/mobile/src/ui/TorrServerScreen.tsx`, `apps/mobile/src/app/engine.ts` (state exposure)

**Interfaces:** Consumes: `AppEngine.engineManager`/adapter (health/status из EngineManager, НЕ /echo).

- [ ] **Step 1:** Тумблер «Локальный движок» вкл/выкл; special row «Локальный движок» в списке (статус из EngineManager; select → playback-путь rust-local; TorrServer-протокол не эмулируется — Non-Goal спеки).
- [ ] **Step 2:** Предупреждение о ресурсах (ADR-018 §12).
- [ ] **Step 3:** typecheck/lint/test; device smoke (движок стартует, статус виден).
- [ ] **Step 4:** Commit: `feat(mobile): local engine source entry`.

### Task 16: TorrServe handoff + гейт в App.tsx

**Files:**
- Modify: `apps/mobile/src/ui/TorrServerScreen.tsx` (кнопка «Скачать TorrServe» → `Linking.openURL` на YouROK/TorrServe releases), `apps/mobile/src/app/App.tsx` (гейт)

**Interfaces:** Consumes: `decideGate` (Task 4), фоновая проба Task 6.

- [ ] **Step 1:** App.tsx стартовое решение (едино с Task 4, спека §6): активный source задан → сразу Home (оптимистичный вход) + фоновая проба; проба завершена → `decideGate` (unreachable → показать экран TorrServer); engine healthy → Home; иначе экран.
- [ ] **Step 2:** Возвратный путь (спека §6, обязательно): HomeScreen получает `onOpenTorrServer`-колбэк (кнопка/пункт в вкладке «Настройки» — builder выбирает точку входа), App рендерит экран TorrServer поверх Home; проверить после skipped-startup (device smoke: с reachable-источником пользователь может открыть экран и увидеть настройки).
- [ ] **Step 3:** Кнопка handoff (ссылка не хардкодит версию: GitHub releases latest / F-Droid page).
- [ ] **Step 4:** Тест гейт-поведения в App (extract decision в чистую функцию уже есть — Task 4; UI-тест не обязателен, device smoke — да).
- [ ] **Step 5:** Commit: `feat(mobile): screen gate + TorrServe handoff`.

### Task 17: Финальная интеграция + проверки

**Files:** все затронутые; i18n parity.

- [ ] **Step 1:** `pnpm --filter @omp/mobile test`, `typecheck`, `lint`, `build` — green.
- [ ] **Step 2:** architecture checks (`node tools/ci/architecture-checks.mjs`) — green.
- [ ] **Step 3:** Device smoke S21 (adb): полный поток — discovery (мост+native), auth, креды, привязка/смена сети, движок, handoff. Результат записать отдельно (устройство ≠ CI).
- [ ] **Step 4:** Обновить `docs/knowledge/` (Code Map: новые файлы mobile; TorrServer Integration — mobile-срез) + Wiki-страница Clients/TorrServer при мерже (правило владельца).
- [ ] **Step 5:** PR (отдельная ветка `feat/mobile-torrserver`), CI + reviewer bots по политике; merge — только после зелёного и без findings.

---

## Порядок и фазы (риск-митигация спеки)

- **Фаза A (Tasks 1–7):** чистая логика + тесты, без нативных зависимостей — проверяема полностью авто-тестами.
- **Фаза B (Tasks 8–10):** нативные способности (Dependency Control + spike S21).
- **Фаза C (Tasks 11–16):** UI-интеграция.
- **Фаза D (Task 17):** финальные проверки + PR.

Зависимости: 2→7, 3→11, 4→16, 5→6→11/12/13/14, 8→13, 9→11 (provider), 10→13. Фазы A и B независимы.