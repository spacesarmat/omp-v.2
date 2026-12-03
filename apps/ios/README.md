# OMP для iOS (iPhone + iPad)

Каркас на SwiftUI с той же архитектурой, что Android-телефон: один модуль —
одна папка, экраны регистрируются через `FeatureHost`, дизайн приходит из
общих токенов `packages/design` (тема `mobile`).

## Требования

- macOS + Xcode 15+;
- [XcodeGen](https://github.com/yonaskolb/XcodeGen): `brew install xcodegen`;
- Node.js 22.13+ (для генерации токенов).

`OMP.xcodeproj` в git не хранится: он генерируется из `project.yml`.

## Сборка

```bash
npm run tokens          # из корня репозитория: создаст Design/Generated/OmpTokens.swift
cd apps/ios
xcodegen generate
open OMP.xcodeproj
```

Или из консоли:

```bash
xcodebuild -project OMP.xcodeproj -scheme OMP \
  -destination 'platform=iOS Simulator,name=iPhone 15' \
  CODE_SIGNING_ALLOWED=NO build
```

Тесты:

```bash
xcodebuild -project OMP.xcodeproj -scheme OMP \
  -destination 'platform=iOS Simulator,name=iPhone 15' test
```

## Структура

```
apps/ios/
├─ project.yml                 описание проекта для XcodeGen
├─ OMP/
│  ├─ App/                     OmpApp, RootView
│  ├─ Core/                    AppContainer, FeatureModule/FeatureHost
│  ├─ Data/                    модели и репозиторий
│  ├─ Design/                  Theme.swift + Generated/OmpTokens.swift
│  └─ Feature/Home/            HomeFeature + HomeView
└─ Tests/OmpTests/             XCTest на реестр модулей
```

`Design/Generated/` перезаписывается командой `npm run tokens` — не редактируйте
этот каталог вручную и не коммитьте его.

## Общий дизайн с Android

Тема `mobile` в `packages/design/tokens` — единый источник значений для
Android-телефона/планшета и iPhone/iPad. Шаблон экрана тоже общий: заголовок,
вертикальный список рядов, горизонтальные ленты карточек; на планшетах
масштабируются отступы и карточки (`OmpTokens.Layout.tabletScale`).
Подробнее — [docs/MOBILE_DESIGN.md](../../docs/MOBILE_DESIGN.md).

## Что осталось сделать до App Store

- заменить `Assets.xcassets` (иконка, акцентный цвет, launch screen) на реальные;
- настроить `DEVELOPMENT_TEAM` и подпись в `project.yml`;
- добавить `NSAppTransportSecurity` / разрешения, если появятся сетевые и
  медиа-возможности;
- проверить, что iPad не включает Split View (`UIRequiresFullScreen`) и ориентация
  остаётся портретной;
