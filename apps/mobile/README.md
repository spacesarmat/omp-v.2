# @omp/mobile

Оболочка React Native 0.89 (bare, Hermes, New Architecture) — точка входа мобильного
клиента. Статус: skeleton Фазы 2 — минимальный экран (`src/app/App.tsx`) и smoke-тест
ajv против `@omp/event-contracts` на устройстве (S21); см. аудит §8, ADR-022, ADR-023.

## Скрипты

Запуск из корня репозитория:

- `pnpm --filter @omp/mobile test` — vitest (юнит-тесты, environment node, `src/**/*.test.ts`).
- `pnpm --filter @omp/mobile typecheck` и `build` — `tsc --noEmit` (без Android SDK).
- `pnpm --filter @omp/mobile start` — Metro dev server.
- `pnpm --filter @omp/mobile android` / `ios` — запуск на устройстве/эмуляторе/симуляторе.

## Перед bundle и нативной сборкой

1. `pnpm codegen` (корень) — генерирует типы контрактов (git-ignored файлы);
   обязателен перед Metro-бандлом и Gradle-сборкой.
2. `pnpm --filter @omp/event-contracts build` — dist-сборка контракта (exports
   пакета указывают только на `dist/`); скрипты `start`/`android`/`ios`/
   `typecheck`/`build` пакета @omp/mobile вызывают её автоматически, но для
   прямой Gradle-сборки (assembleRelease) её нужно выполнить вручную.
3. Monorepo: Metro резолвит pnpm-workspace через `metro.config.js`
   (`nodeModulesPaths` + `watchFolders`); Gradle-сборка использует
   `@react-native/gradle-plugin` и `hermes-compiler` из `node_modules`
   пакета (прямые devDependencies: строгий layout pnpm не выносит
   транзитивные зависимости react-native в node_modules приложения).

## Ограничения платформ

- Android: portrait-only на телефонах (sw < 600dp, `screenOrientation="portrait"`, ADR-022 D3); на планшетах Android 16+ (sw ≥ 600dp) платформа разрешает rotation (targetSdk 36+), ландшафтные раскладки планшетов — отдельная будущая фаза (ADR-022, large-screen exception).
- Сборка iOS требует macOS; в CI нет macOS-раннера — iOS-джоб отложена (аудит §9.3).
- В Фазе 2 test-раннер не был; юнит-тесты на vitest добавлены Task 1 плана mobile TorrServer (`vitest.config.ts`, `src/**/*.test.ts`).