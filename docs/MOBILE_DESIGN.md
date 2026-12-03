# Общий мобильный шаблон (Android + iOS)

Один дизайн для телефонов и планшетов Android и для iPhone/iPad. Отличается
только плотность на больших экранах — состав экранов, цвета, типографика и
пропорции карточек одинаковые. The template is **portrait only**: Android pins `android:screenOrientation="portrait"` with `resizeableActivity="false"`, iOS restricts to `UIInterfaceOrientationPortrait` with `UIRequiresFullScreen`.

8. Bottom tab bar pinned above the phone controls: Android - the Column uses
   `safeDataPadding()`, so the bar (last child) sits at the bottom of the drawable
   area, over the hardware-control strip never; iOS - SwiftUI keeps the VStack's
   last child (BottomTabBar) above the home-indicator safe zone automatically.
   Parity: same position, same height (`layout.tab-bar-height`), labels clear of
   physical buttons on both platforms.

## Screens map (5 screens, 4 tabs)

```
home      search      library      profile        <- bottom tab bar (text labels)
  └ details                                          <- pushed above the tabs
```

| Screen | Content | States |
| --- | --- | --- |
| Home | welcome banner 16:9, rows of cards (continue watching, popular, channels) | loading (skeletons), error |
| Search | filter field, genre chips, results grid (client-side filtering of demo data) | empty, results |
| Library | grid of saved titles, counter | empty, error (saved id left the catalog) |
| Details | hero 16:9, name, meta (year · genre · rating), two actions, description, episodes (when series), tape "Similar titles" | loading, error |
| Profile | avatar placeholder, name, list of items (About the app, Settings, Log out), version | — |

Screen structure: top bar (title / back) → content → bottom tab bar (root screens
only). Details renders without the bottom bar.

## Navigation (own implementation, no third-party libs)

- `Navigator` = current tab + stack of routes above it (`details` gets argument `id`);
- Android: `core/Navigator.kt` (Compose state), system Back via `BackHandler` in
  `ui/AppShell.kt`; iOS: `Core/Navigator.swift` (`ObservableObject`), text "Back"
  control in `AppTopBar` when the stack is not empty;
- card tap: `navigator.open("details", id)` (Android) / `open(path: "details", arg:)`
  (iOS); tab tap: `selectTab(...)` — it also drops the stack.

## Startup splash (brand mark)

The OMP logo shows on app startup until the first screen paints, then fades out.
Canonical asset: `packages/design/brand/logo-mark.svg` (distributed by `tools/gen-brand.mjs`).

| Platform | How |
| --- | --- |
| webOS / Tizen | `<img id="boot-logo">` in index.html served before the bundle runs; CSS fade via `--omp-motion-*` tokens |
| Android | `OmpLogoMark.kt` — Canvas drawing from tokens (Compose has no SVG support, no new deps) under a bg Surface until first frame |
| iOS | `OmpLogoMark.swift` — Canvas twin; `UILaunchScreen` covers pre-view time |

Launcher PNG icons stay placeholder assets until an icon pass provides raster exports.

## Components (same set and behavior on both platforms)

| Component | Android | iOS |
| --- | --- | --- |
| AppShell | `ui/AppShell.kt` | `App/AppShell.swift` |
| AppTopBar | `ui/components/AppTopBar.kt` | `Design/Components/AppTopBar.swift` |
| BottomTabBar | `ui/components/BottomTabBar.kt` | `Design/Components/BottomTabBar.swift` |
| MediaCard | `ui/components/MediaCard.kt` | `Design/Components/MediaCard.swift` |
| MediaRow | `ui/components/MediaRow.kt` | `Design/Components/MediaRow.swift` |
| SectionHeader | `ui/components/SectionHeader.kt` | `Design/Components/SectionHeader.swift` |
| Chip | `ui/components/Chip.kt` | `Design/Components/Chip.swift` |
| ActionButton (+ActionVariant) | `ui/components/ActionButton.kt` | `Design/Components/ActionButton.swift` |
| EmptyState | `ui/components/EmptyState.kt` | `Design/Components/EmptyState.swift` |
| SkeletonCard | `ui/components/SkeletonCard.kt` | `Design/Components/SkeletonCard.swift` |
| Card grid (2 → 4 columns) | `LazyVerticalGrid` inside screens | `Design/Components/CardGrid.swift` |

All components live in separate files; styles/sizes come from tokens only.
Strings live in one place per platform: Android `res/values/strings.xml`, iOS
`Design/Theme.swift` (`enum S`). The i18n task (docs/tasks/i18n.md) unifies them.
## Источник правды

```
packages/design/tokens/base.json        базовые значения
packages/design/tokens/themes/mobile.json  тема mobile: android-phone + ios
            │ npm run tokens
            ├─ build/android/mobile/     Compose-токены (Kotlin + XML)
            └─ apps/ios/OMP/Design/Generated/OmpTokens.swift
```

Тема `mobile` привязана к двум платформам сразу (`packages/design/tokens/themes.json`),
поэтому Android и iOS физически не могут разойтись в значениях. Android TV
использует отдельную тему `android-tv`.

## Каркас экрана

```
┌───────────────────────────────────────────┐
│ OMP                              (заголовок)
│ Кино, сериалы и ТВ — в одном месте (подпись)
│
│ Продолжить просмотр                       │
│ ┌────┐ ┌────┐ ┌────┐ ┌────┐  → прокрутка  │
│ │card│ │card│ │card│ │card│                │
│ └────┘ └────┘ └────┘ └────┘                │
│
│ Популярное                                │
│ ┌────┐ ┌────┐ ┌────┐ ...                  │
└───────────────────────────────────────────┘
```

- вертикальный список рядов (`LazyColumn` / `ScrollView`+`VStack`);
- ряд = заголовок + горизонтальная лента карточек (`LazyRow` / `ScrollView(.horizontal)`);
- карточка = градиент, название, подпись, бейдж в правом верхнем углу;
- отступы и размеры — только из токенов `OmpLayout` / `OmpSpace` / `OmpRadius`.

## Метрики

| Токен | Телефон | Планшет (`scale = 1.5`) |
| --- | --- | --- |
| `layout.screen-padding` | 16 | 24 |
| `layout.row-gap` | 12 | 18 |
| `layout.card-width` | 160 | 240 |
| `layout.card-height` | 220 | 330 |
| `space.3` (внутри карточки) | 12 | 18 |
| `radius.md` | 12 | 12 (не масштабируется) |

Правило: на планшете **не меняется структура**, масштабируются отступы и
размеры карточек на `layout.tablet-scale` (сейчас 1.5). Радиусы и типографика
остаются прежними, чтобы интерфейс не «разъезжался».

Порог планшета: ширина ≥ 600dp/pt (Android — `maxWidth >= 600.dp`,
iOS — `horizontalSizeClass == .regular`).

## Соответствие реализаций

| Элемент | Android | iOS |
| --- | --- | --- |
| Точка входа | `MainActivity` | `OmpApp` + `RootView` |
| Сборка зависимостей | `AppContainer` | `AppContainer` |
| Реестр экранов | `FeatureHost` (Kotlin) | `FeatureHost` (Swift) |
| Модуль | `feature/<name>/XxxFeature.kt` | `Feature/<Name>/XxxFeature.swift` |
| Экран | `Composable` | `View` |
| Заголовок | `MaterialTheme.typography.headlineLarge` | `.system(size: OmpTokens.OmpFont.sizeXl, weight: .bold)` |
| Ряд | `LazyRow` | `ScrollView(.horizontal) { HStack }` |
| Карточка | `Card` + `Box` | `ZStack` + `RoundedRectangle` |
| Планшетный масштаб | `maxWidth >= 600.dp` | `horizontalSizeClass == .regular` |

## Правила

1. Цвета и размеры — только `OmpTokens`. Хардкод `#RRGGBB` в экранах запрещён.
2. Новый экран — новый модуль: `node tools/new-module.mjs android-phone <имя>` /
   `node tools/new-module.mjs ios <имя>`.
3. Пропорции карточек не меняются между платформами: 160×220 (2:3-ish) на
   телефоне. Если нужен другой формат (например 16:9 для каналов) — это новый
   токен, а не локальное значение.
4. Планшет — это увеличенный телефон, а не отдельный дизайн: не добавляйте
   «планшетную» навигацию без отдельного решения.
5. Безопасные зоны: iOS — `.ignoresSafeArea()` только для фона; контент живёт
   внутри safe area. Android — `WindowInsets` по мере необходимости.
6. Минимальная зона нажатия — 44×44pt (iOS) / 48×48dp (Android); карточка
   заведомо больше.
7. Только портретная ориентация. Андроид: `screenOrientation="portrait"`,
   `resizeableActivity="false"`; iOS: `UISupportedInterfaceOrientations` = только
   `UIInterfaceOrientationPortrait`, `UIRequiresFullScreen = true` (иначе iPad
   включает Split View). Ландшафтных раскладок, двухпанельных экранов и
   перестроений при повороте нет.

## Как изменить дизайн

```bash
# 1. правим JSON
packages/design/tokens/themes/mobile.json
# 2. перегенерируем
npm run tokens
# 3. проверяем
npm run pr
```

Android подхватит изменения при следующей сборке Gradle (каталоги токенов
подключены через `sourceSets`), iOS — при следующей сборке Xcode (файл
`Design/Generated/OmpTokens.swift` перезаписан).

## Чек-лист паритета

- [ ] значения в `build/android/mobile` и `OmpTokens.swift` совпадают;
- [ ] на телефоне и планшете одинаковый набор рядов и карточек;
- [ ] масштаб на планшете — `layout.tablet-scale`, без локальных множителей;
- [ ] тёмный фон, светлый текст, акцент один и тот же;
- [ ] только портрет: поворот не меняет раскладку, Split View на iPad не
  активируется.
