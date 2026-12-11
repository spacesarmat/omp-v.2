---
type: plan
status: proposed
date: 2026-12-11
tags: [plan, react-native, mobile, phase-2]
---

# Фаза 2 RN-миграции: apps/mobile skeleton — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Поднять bare React Native 0.8x skeleton в `apps/mobile` (Hermes, New Architecture, portrait-only), проверить ajv-кодген на Hermes и собрать CI Android-джоб — критерии выхода Фазы 2 аудита.

**Architecture:** Bare RN-проект внутри pnpm-workspace (`apps/*` уже покрыт), пакет `@omp/mobile`. TV/desktop-код не затрагивается; shared-пакеты (`core/*`, `contracts/*`) подключаются только чтением (smoke-тест контрактов). Вся нативная тулчейна — внутри `apps/mobile/` (allowlist `tools/ci/architecture-checks.mjs`).

**Tech Stack:** React Native 0.89.0 (актуальный stable на дату плана; ветка 0.8x по ADR-022), React ^19.3.0 (peer RN 0.89), Hermes, New Architecture, TypeScript 5.9, pnpm 12.26, Gradle (wrapper из RN-шаблона), JDK 17+ (локально Temurin 21).

**Spec:** `docs/architecture/react-native-migration-audit.md` §8 «Фаза 2» (approved 2026-12-11), ADR-022 (mobile stack), ADR-023 (mobile storage).

## Global Constraints

- RN **0.8x**, точная версия — **0.89.0** (pin + lockfile; security-правила §17: каждая зависимость с обоснованием).
- **Hermes + newArchEnabled=true** (Fabric/TurboModules/JSI) — ADR-022 D1; проверить фактические значения в `android/gradle.properties` шаблона.
- **Portrait-only** — ADR-022 D3 (контракт из `test-app` AndroidManifest.xml).
- **Bare RN, без Expo** — ADR-022 D2.
- **TV/desktop не трогаются**: `apps/client`, `tv.css`, общие пакеты — без изменений; shared-код сохраняет Chromium-53 baseline (ADR-022 D8). RN-only код может использовать современный синтаксис.
- **Без динамической загрузки кода** — все зависимости bundle'ятся (ADR-008/ADR-022 D7).
- **Секреты**: Фаза 2 собирает только unsigned debug APK; keystores — тема Фаз 5+ и только CI secrets (§7, §11).
- Не добавлять зависимости без обоснования; не удалять `test-app`; не трогать untracked-мусор main.
- UTF-8 без BOM для .md/.json (проверяет `architecture-checks.mjs`); валидный JSON.
- Commit/push/merge — только с разрешения владельца (выдано на этот план; PR — по отдельной команде).
- Верификация любых state-changing git/GitHub операций через shell (owner rule 2026-12-09).
- PowerShell: GraphQL/JSON/сложные one-liner'ы — через файлы (.mjs/.graphql/.ps1); `gh --json` — camelCase поля.

## Решения Фазы 2 (зафиксированы планом; владелец может отклонить до старта)

1. **Хранилище (ADR-023 «выбор в Фазе 2»): MMKV.** Обоснование: порт `StorageLike` (`apps/client/src/settings/settings.ts:22-25`) — синхронный (`getItem`/`setItem` без Promise); MMKV синхронен → 1:1 без обёрток; AsyncStorage асинхронен и потребовал бы async-адаптера или изменения порта. Зависимость добавляется в Фазе 3 (адаптер), в Фазе 2 не подключается.
2. **Тесты `@omp/mobile` в Фазе 2: нет отдельного test-раннера.** Критерий «тесты зелёные» аудита = существующий набор репозитория (167 тестов) остаётся зелёным; jest + @testing-library/react-native (§7.3) добавляются в Фазе 3 вместе с первыми модулями. Скрипт `test` у пакета не создаётся (`pnpm -r test` пропускает пакеты без скрипта).
3. **Структура**: сразу целевая из аудита §7.1 — `src/app/` (composition root), остальное (`features/`, `theme/`, `platform/`) по мере появления кода в Фазе 3+. Не создавать пустые каталоги.
4. **`build`-скрипт `@omp/mobile` = `tsc --noEmit`** (SDK-free, требование аудита §3.4: `pnpm -r build` в Linux-джобе не должен падать без Android SDK).
5. **CI Android-джоб** — только `assembleDebug` (unsigned), SHA-pinned официальные actions; кэш Gradle не вводится (опция аудита — отложена, меньше surfaces).
6. **iOS-джоб откладывается** до появления macOS-раннера — фиксируется как known limitation (аудит §9.3).

## Review Focus

- **ajv `new Function` на Hermes** (главный риск, аудит §9.2): валидаторы `@omp/event-contracts`/`@omp/module-contracts` компилируются через `new Function` на import-time; если Hermes запрещает — импорт падает сразу. Пинится Task 3 (device smoke + fallback-ветка).
- **Metro + pnpm monorepo**: строгая раскладка node_modules и workspace-пакеты могут не резолвиться дефолтным metro-конфигом. Пинится Task 2 (реальный metro bundle).
- **Корневые рекурсивные скрипты** (`pnpm lint`/`build`/`test` = `pnpm -r ...`): новый пакет должен проходить все три, иначе CI main сломается. Пинится Task 1 (lint+build) и Task 4 (CI-прогон).
- **Portrait-only контракт** (ADR-022 D3): легко потерять при правках манифеста. Пинится Task 1 (проверка атрибута) + Task 3 (device).
- **Сгенерированные контракты до bundle**: metro-бандл и gradle bundle-шаг требуют `pnpm codegen` (generated git-ignored). Пинится Task 3/4 (codegen перед bundle/сборкой).
- **Регрессия TV**: общие пакеты не меняются; проверяется сборкой `@omp/client` и git diff shared-каталогов. Пинится Task 5.

---

### Task 0: Prerequisites (выполнено до плана)

- [x] Локальный `main` fast-forward `9dc6b81` → `23256a4` (0 ahead, ancestor-check пройден).
- [x] Worktree `C:\Users\ANDYBUM\Projects\omp-v.2-mobile`, ветка `feat/mobile-rn-skeleton` от `origin/main`.
- [x] Базовая линия: `pnpm build` ✅, `pnpm test` ✅ (122+9+34+2 = 167), `architecture-checks` ✅.
- [x] Окружение: JDK 21 (Temurin), Android SDK (platforms 34–37, build-tools 34–36, cmdline-tools 12.0, NDK), S21 в adb (`R5CR102C5AA`).

---

### Task 1: Scaffold `@omp/mobile` (RN 0.89 bare + monorepo-конфиги)

**Files:**
- Create: `apps/mobile/**` (генерация RN CLI: index.js, App.tsx→переедет в Task 2, android/, ios/, gemfile, _gitignore, package.json, tsconfig.json, metro.config.js, babel.config.js)
- Modify: `apps/mobile/package.json` (name `@omp/mobile`, скрипты), `apps/mobile/tsconfig.json` (extends base), `apps/mobile/metro.config.js` (monorepo), `apps/mobile/android/app/src/main/AndroidManifest.xml` (portrait), `apps/mobile/android/app/build.gradle` (applicationId), `eslint.config.js` (блок apps/mobile .js/.cjs)
- Test: проверки командой (typecheck/lint/build/architecture-checks)

**Interfaces:**
- Consumes: `tsconfig.base.json` (strict, verbatimModuleSyntax, isolatedModules), pnpm workspace `apps/*`.
- Produces: пакет `@omp/mobile` со скриптами `typecheck`, `build` (оба = `tsc --noEmit`); metro-конфиг, резолвящий workspace-пакеты; applicationId `com.omp.mobile`.

- [ ] **Step 1: Сгенерировать проект RN CLI**

Run (из workdir `apps/`):
```
npx --yes @react-native-community/cli@21.1.2 init OMPMobile --directory mobile --version 0.89.0 --package-name com.omp.mobile --skip-install --skip-git-init --install-pods false --title "OMP Mobile"
```
Ожидание: каталог `apps/mobile` создан, git не инициализирован внутри, установка зависимостей пропущена.
Примечания (флаги проверены по исходникам CLI 21.1.2, latest на 2026-12-11): `--pm pnpm` не
поддерживается (только yarn/npm/bun; при неподдерживаемом значении CLI выходит с ошибкой до
создания проекта) — зависимости ставит `pnpm install` из корня (Step 5); `--version 0.89.0`
пинит версию RN (без него CLI берёт latest); `--package-name com.omp.mobile` задаёт Android
package/namespace и iOS bundle ID согласованно на этапе генерации шаблона.

- [ ] **Step 2: Именные правки шаблона**

- `apps/mobile/package.json`: `"name": "@omp/mobile"`; скрипты: `typecheck: "tsc --noEmit"`, `build: "tsc --noEmit"` (SDK-free); удалить/оставить `start`/`android`/`ios` как в шаблоне (пригодятся для device-сборки).
- `apps/mobile/android/app/build.gradle`: проверить, что `applicationId` и `namespace` = `com.omp.mobile` (задаётся `--package-name` на Step 1; в шаблоне 0.89 namespace вынесен отдельно, а manifest использует относительные имена `.MainActivity`/`.MainApplication`, которые резолвятся в namespace). Если `--package-name` применился не полностью — менять namespace, package-декларации Kotlin-файлов и относительные имена в manifest одновременно; менять только namespace запрещено (имена укажут на несуществующие классы).
- `apps/mobile/android/app/src/main/AndroidManifest.xml`: на `<activity>` добавить `android:screenOrientation="portrait"` (ADR-022 D3).
- Проверить `android/gradle.properties`: `hermesEnabled=true`, `newArchEnabled=true` (дефолт 0.8x; зафиксировать фактические значения в отчёте).

- [ ] **Step 3: tsconfig + metro для monorepo**

- `apps/mobile/tsconfig.json`: `"extends": "../../tsconfig.base.json"` + опции шаблона RN (jsx, module/moduleResolution под metro, `types: []`), убрать конфликтующие с base (template usually sets target/module — сверить при слиянии; `verbatimModuleSyntax`/`isolatedModules` из base сохранить).
- `apps/mobile/metro.config.js`: `getDefaultConfig` + `watchFolders: [<repo root>]` + `nodeModulesPaths: [<root>/node_modules, <apps/mobile>/node_modules]` (стандартный паттерн RN monorepo; pnpm strict layout).

- [ ] **Step 4: ESLint-блок для нативных конфигов**

В `eslint.config.js` добавить блок до конца массива:
```js
{
  // RN native tooling (metro/babel configs are CJS .js): Node globals allowed.
  files: ['apps/mobile/**/*.{js,cjs}'],
  languageOptions: { globals: globals.node },
},
```
(Точку входа `index.js` и `src/**/*.tsx` блок не затрагивает — они ESM/TS.)

- [ ] **Step 5: Установка и проверки**

Run: `pnpm install` (из корня worktree)
Ожидание: workspace резолвит `apps/mobile`; если pnpm сообщит про игнорируемые build-скрипты зависимостей — зафиксировать какие и решить (allowBuilds) с обоснованием, не вслепую.

Run: `pnpm --filter @omp/mobile typecheck`; `pnpm lint`; `pnpm build`; `node tools/ci/architecture-checks.mjs`
Ожидание: все exit 0. Если pnpm-lock изменился — это часть коммита.

- [ ] **Step 6: Commit**

```
git add apps/mobile eslint.config.js pnpm-lock.yaml
git commit -m "feat(mobile): scaffold @omp/mobile RN 0.89 skeleton (PR-track feat/mobile-rn-skeleton)"
```
Верифицировать: `git status --short` чисто (кроме untracked-мусора, не belonging к задаче).

---

### Task 2: Минимальный экран + реальный Metro-бандл

**Files:**
- Create: `apps/mobile/src/app/App.tsx`, `apps/mobile/index.js` (правка импорта)
- Test: metro bundle команда + typecheck

**Interfaces:**
- Consumes: пакет `@omp/mobile` (Task 1), metro monorepo-конфиг.
- Produces: `App` компонент из `src/app/App.tsx` (default export не требуется — именованный `App`); рабочий `react-native bundle` прогон.

- [ ] **Step 1: Перенести App в целевую структуру**

- `apps/mobile/src/app/App.tsx`: именованный export `App` — минимальный экран: `View` (фон из токенов пока константа `#101418`, полный theme-объект — Фаза 4) + `Text` «OMP Mobile» + строка диагностики `OS ${Platform.Version}` (Android — API level, iOS — версия системы; `Platform.Version` не является версией RN) и признак Hermes (`!!(global as any).HermesInternal` — документированный признак Hermes в RN; `global.hermesVersion` RN не определяет).
- `apps/mobile/index.js`: импорт `{ App }` из `./src/app/App`, регистрация как в шаблоне.

- [ ] **Step 2: Проверки**

Run: `pnpm --filter @omp/mobile typecheck` — exit 0.
Run: metro bundle (из `apps/mobile`):
```
pnpm exec react-native bundle --platform android --dev true --entry-file index.js --bundle-output <temp>/index.bundle --assets-dest <temp>/assets
```
Ожидание: bundle собирается без ошибок резолва (доказывает, что pnpm-monorepo + metro настроены). `<temp>` = `%TEMP%\opencode\rn-bundle-check`.

- [ ] **Step 3: Commit**

```
git add apps/mobile/src apps/mobile/index.js
git commit -m "feat(mobile): minimal App screen under src/app, metro bundle verified"
```

---

### Task 3: ajv smoke-тест на Hermes (риск §9.2)

**Files:**
- Create: `apps/mobile/src/smoke/ajv-smoke.ts`
- Modify: `apps/mobile/src/app/App.tsx` (рендер результата smoke), `apps/mobile/package.json` (dependency `@omp/event-contracts: workspace:*`)
- Test: device run на S21 (logcat)

**Interfaces:**
- Consumes: `@omp/event-contracts` (сгенерированные типы через `pnpm codegen`; валидатор из `contracts/events/src`).
- Produces: `runAjvSmoke(): { ok: boolean; detail: string }` — результат для отчёта и для решения о fallback.

- [ ] **Step 1: Подключить контракты**

- `pnpm --filter @omp/mobile add @omp/event-contracts@workspace:*` (обоснование: smoke-тест Фазы 2 аудита §8 + подготовка Фазы 3; минимальная зависимость).
- `pnpm codegen` — сгенерировать типы контрактов (git-ignored).

- [ ] **Step 2: Модуль smoke**

`apps/mobile/src/smoke/ajv-smoke.ts`: собрать минимальный валидный `EventEnvelope` (поля схемы — взять из `contracts/events/schemas/event-envelope.schema.json` и `src/index.ts` на момент исполнения), прогнать штатный валидатор пакета, вернуть `{ ok, detail }`; прогнать и невалидный payload (ожидать reject) — полная проверка пути codegen и `new Function`.
`App.tsx`: вызвать `runAjvSmoke()` в `useEffect`, результат вывести строкой `ajv smoke: ok/FAIL (detail)` и продублировать в `console.log('[omp-smoke]', ...)`.

- [ ] **Step 3: Проверка typecheck/bundle**

Run: `pnpm --filter @omp/mobile typecheck`; metro bundle (как Task 2 Step 2). Ожидание: exit 0.

- [ ] **Step 4: Сборка debug APK**

Run (из `apps/mobile/android`): `./gradlew assembleDebug`
Ожидание: BUILD SUCCESS (первый прогон downloads Gradle/зависимости — долго, это нормально). Зафиксировать фактические compileSdk/AGP/JDK-требование из вывода.

- [ ] **Step 5: Device run на S21**

- Metro (заранее, отдельный терминал): RN 0.89 debug-вариант не встраивает JS-бандл в APK — из `apps/mobile` запустить `pnpm exec react-native start --port 8081`.
- `adb reverse tcp:8081 tcp:8081` (устройство ↔ Metro на хосте; проверить `adb reverse --list`).
- `adb install -r apps/mobile/android/app/build/outputs/apk/debug/app-debug.apk`
- Запуск: `adb shell monkey -p com.omp.mobile 1` (или `am start`).
- Альтернатива без Metro — APK со встроенным бандлом (release-сборка); основной путь smoke-теста: Metro + `adb reverse`.
- `adb logcat -d` → filtr по `omp-smoke`/`ReactNative`: зафиксировать результат ajv smoke, признак Hermes, отсутствие crash.
- Скриншот: `adb exec-out screencap -p > <temp>\s21-phase2.png`; проверить portrait-only (ориентация).
- **Decision point:** если `new Function` упал на Hermes → ветка fallback (Task 3b): AJV standalone precompile для `contracts/events` и `core/contracts` (митигция аудита §9.2), повтор Step 3–5. Перед повтором обязательно пересобрать контракты — `pnpm --filter @omp/event-contracts --filter @omp/module-contracts build` (пакеты экспортируют `dist/`; без rebuild повторный тест загрузит старый валидатор и повторит исходный сбой). Итог зафиксировать в отчёте любым исходом. Правки precompile (contracts/, core/) фиксируются отдельным коммитом в Step 6 — основной commit их не stage'ит.

- [ ] **Step 6: Commit**

Основной путь:
```
git add apps/mobile/src apps/mobile/package.json pnpm-lock.yaml
git commit -m "feat(mobile): ajv/event-contracts smoke test on Hermes (S21)"
```

Если сработал fallback (Task 3b) — правки precompile отдельным коммитом (иначе их не увидит ни финальная проверка Task 5, ни отчёт):
```
git add contracts core
git commit -m "fix(contracts): ajv standalone precompiled validators for Hermes"
```

---

### Task 4: CI Android-джоб

**Files:**
- Modify: `.github/workflows/ci.yml`
- Test: реальный CI-прогон на ветке (push разрешён владельцем)

**Interfaces:**
- Consumes: существующий policy SHA-pinned actions (checkout `3d3c42e5...` v7.0.1, setup-node `8fccf151...` v7.2.0 в файле).
- Produces: job `mobile-android`: checkout → setup-java (SHA, версия из Step 1) → corepack pnpm → install --frozen-lockfile → `pnpm codegen` → `./gradlew assembleDebug` (working-directory `apps/mobile/android`).

- [ ] **Step 1: Выяснить требования шаблона и SHA setup-java**

- Из gradle-конфигов Task 1: какая Java требует AGP/RN 0.89 (17 или 21) — взять фактическое значение, не угадывать.
- SHA `actions/setup-java` (текущий major): через `gh api repos/actions/setup-java/releases/latest` (или tags) — записать exact SHA + тег в комментарий.

- [ ] **Step 2: Добавить job в ci.yml**

По образцу существующих job'ов (permissions/concurrency уже на уровне workflow). Шаги: checkout@сущ. SHA; setup-java@новый SHA (jdk-version из Step 1); corepack enable + prepare (как в test-джобе); `pnpm install --frozen-lockfile`; `pnpm codegen`; `./gradlew assembleDebug` c `working-directory: apps/mobile/android`. Комментарии — по-английски, как в файле.

- [ ] **Step 3: Локальная пре-проверка**

Run: `pnpm lint`; `pnpm build`; `pnpm test` (корень) — все зелёные с новым пакетом. `node tools/ci/architecture-checks.mjs` — зелёный.

- [ ] **Step 4: Commit job + Push + верификация CI**

- Сначала закоммитить джобу: `git add .github/workflows/ci.yml` + `git commit -m "ci: add mobile-android job"` — git пушит только закоммиченные ревизии, без этого прогон не протестирует новый job.
- `git push origin feat/mobile-rn-skeleton` (разрешено); верифицировать `git rev-parse origin/feat/mobile-rn-skeleton` == HEAD.
- Дождаться runs: `gh run list --branch feat/mobile-rn-skeleton`; убедиться, что прогон идёт за этот commit; все job'ы (architecture-checks, test, mobile-android) — success. При падении mobile-android — фиксить до отчёта (policy CodeRabbit/CI).

- [ ] **Step 5: Fix-forward** — правки ci.yml, если потребовались после прогона: commit + push + повторная верификация runs за новый commit.

---

### Task 5: Документация, финальная верификация, отчёт

**Files:**
- Create: `apps/mobile/README.md`
- Modify: `docs/architecture/react-native-migration-audit.md` (статус Фазы 2 + итоги: версия RN, ajv-исход, storage-решение MMKV, iOS limitation), `docs/knowledge/14-Roadmap/Roadmap.md` (строка Фазы 2)

**Interfaces:**
- Consumes: результаты Task 1–4 (фактические значения).
- Produces: обновлённые документы; Agent Report владельцу.

- [ ] **Step 1: `apps/mobile/README.md`**

Назначение пакета, скрипты (typecheck/build/start/android/ios), требование `pnpm codegen` перед bundle/сборкой, monorepo-заметка (metro watchFolders), portrait-only, статус: skeleton Фазы 2. Кратко, по конвенции apps/*/README.md.

- [ ] **Step 2: Статусы в аудит-доке и Roadmap**

Аудит §8 Фаза 2: отметить выполненной с датой и фактическими итогами (RN 0.89.0, ajv-результат, MMKV-решение, iOS отложен). Roadmap: строка вида «Фаза 2 (apps/mobile skeleton) — done 2026-12-11». UTF-8, без перекодировок (owner encoding rules: правки точечные).

- [ ] **Step 3: Финальные проверки**

Run: `pnpm build`; `pnpm test`; `pnpm lint`; `node tools/ci/architecture-checks.mjs`; `pnpm --filter @omp/client build` (TV-сборка не сломана). `git diff origin/main --stat -- core contracts apps/client` — основной путь: ожидаемо пусто (shared/TV не тронуты); если сработал fallback Task 3b — для `core`/`contracts` допустим ненулевой diff, ограниченный файлами precompile-коммита (перечислить его файлы явно и сверить), `apps/client` — пусто в любом случае.

- [ ] **Step 4: Commit + Agent Report**

Commit доков. Отчёт владельцу по формату AGENTS.md: результат, файлы, проверки с фактическими результатами, документы, ограничения/риски (iOS, jest-раннер в Фазе 3, secret-guard на push), follow-up (Фаза 3). **PR не создавать — по команде владельца.**

---

## Self-review (выполнено автором плана)

1. **Spec coverage:** аудит §8 Фаза 2 — RN init ✅(T1), Hermes/newArch ✅(T1 Step 2, T3 device), ajv smoke ✅(T3), codegen prebuild ✅(T3/T4), ESLint-блок ✅(T1), CI Android ✅(T4), критерии выхода ✅(T3 device, T5 проверки, TV не тронут T5). §9.3 iOS — зафиксирован как ограничение (Global Constraints + T5). ADR-023 storage-выбор — решение 1.
2. **Step scan:** каждый step — одно проверяемое действие; тела не расписаны там, где signature/команда всё решают.
3. **Type consistency:** `runAjvSmoke(): { ok: boolean; detail: string }` (T3) едина; `App` именованный export (T2→T3); скрипты `typecheck`/`build` определены в T1 и используются в T2–T5.
4. **Review Focus:** все 6 пунктов привязаны к tasks (ajv→T3, metro/pnpm→T2, рекурсивные скрипты→T1/T4, portrait→T1/T3, codegen→T3/T4, TV→T5).
5. **Proportion:** план ≈ детализация команд и точек решения, не транскрипт кода.