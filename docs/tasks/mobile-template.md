# Задание для strata: мобильный шаблон OMP (Android + iOS)

Скопируйте это сообщение целиком в новый чат. Задание самодостаточно: если у
модели есть доступ к репозиторию — она работает в нём, если нет — создаёт файлы
по указанным путям с нуля.

---

## 0. Роль и результат

Ты — senior-разработчик мобильных приложений. Нужно разработать **шаблон
мобильной версии** приложения OMP: набор экранов, навигацию, переиспользуемые
компоненты и состояния — **одинаково на Android (Kotlin + Compose) и iOS
(SwiftUI)**. Шаблон должен быть готов к наполнению реальными данными, но без
сетевого слоя и воспроизведения видео.

**Шаблон вертикальный: только портретная ориентация.** Ландшафтных раскладок,
двухпанельных экранов и перестроений при повороте нет — ни на телефоне, ни на
планшете, ни на Android, ни на iOS. Подробно — раздел 3.6.

Результат: изменения в репозитории + отчёт по форме из раздела 10.

## 1. Контекст проекта

Монорепозиторий `omp v.2`. Платформы: Android Phone/Tablet (minSdk 26), Android
TV, LG webOS 4+, Samsung Tizen 4+, iPhone/iPad (iOS 15+). У каждой платформы
свой проект. Дизайн мобильных приложений общий: одна тема `mobile` в
`packages/design/tokens` генерируется в Compose-токены и в Swift-файл.

Главные правила проекта:

- каждый модуль — отдельная папка; глобальные функции — отдельные файлы;
- дизайн и оформление — только в токенах и отдельных файлах стилей/компонентов;
- никаких «магических» цветов и размеров в экранах;
- сторонние зависимости не добавляются (проект собирается офлайн);
- Android и iOS обязаны выглядеть одинаково; отличается только плотность на
  планшете.

Ключевые пути:

```
apps/android-phone/app/src/main/java/com/omp/phone/
apps/ios/OMP/
packages/design/tokens/base.json
packages/design/tokens/themes/mobile.json
packages/design/build/android/mobile/          (генерируется, не править)
apps/ios/OMP/Design/Generated/OmpTokens.swift  (генерируется, не править)
tools/gen-tokens.mjs
tools/new-module.mjs
docs/MOBILE_DESIGN.md
docs/CONVENTIONS.md
```

Проверка проекта:

```bash
npm run tokens   # генерация токенов
npm run pr       # токены + тесты ядра + сборка web + дымовой тест
```

## 2. Что уже есть (не ломать)

### 2.1 Токены

`packages/design/tokens/base.json` — группы:

- `color`: brand, brand-strong, accent, bg, surface, surface-raised, text,
  text-muted, border, focus, danger, success;
- `space`: 0–8;
- `radius`: sm, md, lg, pill;
- `font`: family, size-xs/sm/md/lg/xl/2xl, weight-regular/medium/bold,
  line-tight, line-normal;
- `motion`: fast, normal, slow, ease;
- `focus`: ring-width, ring-offset;
- `layout`: screen-padding, row-gap, card-width, card-height, tablet-scale.

`themes/mobile.json` переопределяет размеры для телефонов/планшетов; значение
`layout.tablet-scale = 1.5` — единственный множитель для планшета.

Сгенерированные API:

- Android: `com.omp.design.mobile.OmpTokens` → `OmpTokens.OmpColor.bg`,
  `OmpTokens.OmpSpace.s4`, `OmpTokens.OmpFont.sizeLg`,
  `OmpTokens.OmpLayout.tabletScale` и т.д.;
- iOS: `OmpTokens.OmpColor.bg`, `OmpTokens.OmpSpace.s4`,
  `OmpTokens.OmpFont.sizeLg`, `OmpTokens.OmpLayout.tabletScale` (CGFloat).

Правило: новые значения добавляются в `base.json` (и при необходимости в
`mobile.json`), затем `npm run tokens`. Сгенерированные файлы не коммитятся и
вручную не правятся. Допустимо добавить 2–4 новых токена, если без них не
обойтись (например `layout.tab-bar-height`, `layout.content-max-width`,
`color.overlay`); каждый — обосновать в отчёте.

### 2.2 Архитектура Android (текущая)

`core/FeatureModule.kt`:

```kotlin
enum class Platform { PHONE, TV }

interface FeatureModule {
    val id: String
    val platforms: Set<Platform>
    fun register(host: FeatureHost)
}

class FeatureHost(private val platform: Platform = Platform.PHONE) {
    fun route(path: String, screen: @Composable () -> Unit): FeatureHost
    fun start(modules: List<FeatureModule>): FeatureHost
    fun screen(path: String): (@Composable () -> Unit)?
    fun defaultPath(): String?
}
```

`core/AppContainer.kt`: `catalog: CatalogRepository`, `moduleHost: FeatureHost`.
`MainActivity.kt`: создаёт контейнер, `moduleHost.start(listOf(HomeFeature(...)))`,
показывает `host.screen(defaultPath)`.

`data/Catalog.kt`:

```kotlin
data class Title(val id: String, val name: String, val subtitle: String, val badge: String? = null)
data class Row(val title: String, val items: List<Title>)
```

`data/CatalogRepository.kt`: `interface CatalogRepository { fun homeRows(): List<Row> }`
+ `DemoCatalogRepository`.

`design/Theme.kt`: `OmpTheme { }` — Material3 `darkColorScheme` из токенов.

### 2.3 Архитектура iOS (текущая)

`Core/FeatureModule.swift`:

```swift
enum AppPlatform { case phone, tablet }

protocol FeatureModule {
    var id: String { get }
    var platforms: Set<AppPlatform> { get }
    func register(host: FeatureHost)
}

final class FeatureHost {
    func route<V: View>(_ path: String, start: Bool = false, @ViewBuilder screen: @escaping () -> V)
    @discardableResult func start(modules: [FeatureModule], platform: AppPlatform) -> FeatureHost
    func startScreen() -> AnyView?
    var defaultPath: String? { get }
    var routeCount: Int { get }
}
```

`Core/AppContainer.swift`: `catalog`, `moduleHost` (собирается в `init`).
`App/RootView.swift`: показывает `host.startScreen()`.
`Data/Catalog.swift`: `Title(id, name, subtitle, badge)`, `Row(id, title, items)`.
`Data/CatalogRepository.swift`: `protocol CatalogRepository { func homeRows() -> [Row] }`.
`Design/Theme.swift`: `OmpTheme.background/surface/text/...` — `Color(uiColor:)`.

`Tests/OmpTests/FeatureHostTests.swift` использует текущие сигнатуры — его нужно
обновить вместе с контрактами.

### 2.4 Генератор модулей

`node tools/new-module.mjs android-phone <name>` и `... ios <name>` создают
`Feature` + `Screen/View`. Шаблоны в `tools/new-module.mjs` ссылаются на текущие
сигнатуры `route { ... }` — их нужно обновить под новый контракт (см. 4.1), иначе
сгенерированный код не соберётся.

## 3. Объём работ (MVP)

### 3.1 Навигация и каркас приложения

Нужна простая навигация без сторонних библиотек (нельзя добавлять Navigation
Compose и нельзя требовать iOS 16 / `NavigationStack`):

- 4 вкладки: `home`, `search`, `library`, `profile`;
- стек поверх вкладки для деталей: `details` с аргументом `id`;
- состояние: текущая вкладка + стек маршрутов;
- Android: системный Back — `BackHandler`, если стек не пуст;
- iOS: кнопка «назад» в верхней панели, если стек не пуст;
- переход по карточке: `navigator.open("details", id)`.

Требуемые контракты — в разделе 4. Все существующие вызовы
(`HomeFeature`, `MainActivity`, `AppContainer`, `RootView`, тесты iOS, генератор
модулей) обновить, проект должен оставаться целостным.

### 3.2 Экраны

| Экран | Содержимое | Состояния |
| --- | --- | --- |
| Home | приветственный баннер 16:9, ряды карточек (продолжить, популярное, каналы) | loading (скелетоны), error |
| Search | поле поиска, чипы жанров, сетка результатов (фильтрация демо-данных на клиенте) | empty, результаты |
| Library | сетка сохранённого, счётчик | empty |
| Details | hero 16:9, название, мета (год · жанр · рейтинг), 2 кнопки, описание, список серий (если сериал), ряд «Похожее» | loading, error |
| Profile | плейсхолдер аватара, имя, список пунктов (Настройки, О приложении, Выход), версия | — |

Структура экрана: верхняя панель (заголовок/назад) → контент → нижняя панель
вкладок (для корневых экранов). Детали показываются без нижней панели.

### 3.3 Переиспользуемые компоненты

Одинаковый набор и одинаковое поведение на обеих платформах:

- `AppShell` — каркас: контент + нижняя панель вкладок + обработка Back;
- `AppTopBar` — заголовок, опциональная кнопка «назад»;
- `BottomTabBar` — 4 вкладки, только текстовые подписи (иконки не использовать:
  на Android нет icon-зависимости, паритет важнее);
- `MediaCard` — постер 2:3 (или 16:9 при `wide`), градиент, название, подпись,
  бейдж; клик → колбэк;
- `MediaRow` — заголовок секции + горизонтальная лента;
- `SectionHeader` — заголовок + опциональный счётчик/действие;
- `Chip` — фильтр жанра (выбран/не выбран);
- `ActionButton` — primary/secondary;
- `EmptyState` — заголовок, описание, действие;
- `SkeletonCard` — плейсхолдер загрузки (без сложных анимаций).

Все компоненты — отдельные файлы, стили/размеры — из токенов.

### 3.4 Данные

Расширить `Title` и репозиторий так, чтобы экраны были наполнены:

- `Title`: `id`, `name`, `subtitle`, `badge`, `year`, `genre`, `rating`,
  `description`, `isSeries` (значения по умолчанию — чтобы не ломать Home);
- репозиторий: `homeRows()`, `title(id): Title?`, `savedTitles(): List<Title>`,
  `search(query): List<Title>`, `similar(id): List<Title>` (демо-реализация);
- данные одинаковые на Android и iOS (один и тот же набор).

### 3.5 Планшет

Планшет — это увеличенный телефон в портретной ориентации, отдельной раскладки
нет.

- Android: ширина ≥ 600dp (в портрете) → `layout.tabletScale`; iOS:
  `horizontalSizeClass == .regular` (iPad в портрете — 768pt, всегда regular);
- контент ограничен `layout.content-max-width` и центрирован;
- сетки: `LazyVerticalGrid` / `LazyVGrid` с адаптивными колонками от размера
  карточки; телефон — 2 колонки, планшет — 4;
- структура экранов не меняется, нижняя панель остаётся;
- ландшафтный вариант не проектируется и не проверяется.

### 3.6 Ориентация: строго портрет

Шаблон фиксируется в портретной ориентации на всех мобильных платформах.
Ландшафт и `PortraitUpsideDown` не поддерживаются. Требования:

- **Android**: в `AndroidManifest.xml` у `MainActivity` —
  `android:screenOrientation="portrait"`. Из `android:configChanges` убрать
  `orientation` (при фиксированной ориентации он не нужен, оставить
  `keyboardHidden|screenSize|screenLayout`). У `application` —
  `android:resizeableActivity="false"` (многооконный режим выключен).
- **iOS**: в `OMP/Resources/Info.plist`:
  - `UISupportedInterfaceOrientations` = только `UIInterfaceOrientationPortrait`;
  - `UISupportedInterfaceOrientations~ipad` — только `UIInterfaceOrientationPortrait`;
  - `UIRequiresFullScreen` = `true`, иначе iPad включает Split View и портретная
    фиксация нарушается. На новых iPadOS этот ключ может игнорироваться — тогда
    проверь фактическое поведение и опиши риск в отчёте.
- В коде **не должно быть** проверок ориентации, веток `isLandscape`, отдельных
  ландшафтных размеров и двухпанельных layout (`NavigationSplitView`,
  list-detail рядом).
- Все размеры экрана считать от ширины в портрете; высота — переменная
  (скролл), не фиксировать под конкретную модель.
- Проверить на симуляторе/устройстве: поворот не меняет раскладку; контент
  скроллится; нижняя панель учитывает безопасную зону (home indicator).

## 4. Точные контракты

### 4.1 FeatureHost / FeatureModule

Android:

```kotlin
class FeatureHost(private val platform: Platform = Platform.PHONE) {
    fun route(path: String, screen: @Composable (Navigator) -> Unit): FeatureHost
    fun start(modules: List<FeatureModule>): FeatureHost
    fun screen(path: String): (@Composable (Navigator) -> Unit)?
    fun defaultPath(): String?
}
```

iOS:

```swift
final class FeatureHost {
    func route<V: View>(_ path: String, start: Bool = false,
                        @ViewBuilder screen: @escaping (Navigator) -> V)
    @discardableResult
    func start(modules: [FeatureModule], platform: AppPlatform) -> FeatureHost
    func screen(for path: String) -> ((Navigator) -> AnyView)?
    var defaultPath: String? { get }
    var routeCount: Int { get }
}
```

`FeatureModule` не меняется (Android и iOS).

### 4.2 Navigator

Android (`core/Navigator.kt`):

```kotlin
enum class Tab(val path: String) { HOME("home"), SEARCH("search"), LIBRARY("library"), PROFILE("profile") }

class Navigator {
    var tab: Tab                 // Compose state
    fun selectTab(next: Tab)
    fun open(path: String, arg: String? = null)
    fun back(): Boolean
    val canGoBack: Boolean
    val currentPath: String      // верх стека или tab.path
    val currentArg: String?      // аргумент верхнего маршрута
}
```

iOS (`Core/Navigator.swift`):

```swift
enum AppTab: String, CaseIterable { case home, search, library, profile
    var path: String { rawValue } }

struct AppRoute { let path: String; let arg: String? }

final class Navigator: ObservableObject {
    @Published var tab: AppTab
    @Published private(set) var stack: [AppRoute]
    func selectTab(_ tab: AppTab)
    func open(path: String, arg: String? = nil)
    @discardableResult func back() -> Bool
    var canGoBack: Bool { get }
    var currentPath: String { get }
    var currentArg: String? { get }
}
```

### 4.3 Подключение модулей

Android (`MainActivity`):

```kotlin
val host = container.moduleHost.start(listOf(
    HomeFeature(container.catalog),
    SearchFeature(container.catalog),
    LibraryFeature(container.catalog),
    ProfileFeature(),
    DetailsFeature(container.catalog),
))
setContent {
    OmpTheme {
        val navigator = remember { Navigator() }
        AppShell(navigator = navigator, host = host)
    }
}
```

iOS (`AppContainer` + `RootView`):

```swift
host.start(modules: [
    HomeFeature(catalog: catalog),
    SearchFeature(catalog: catalog),
    LibraryFeature(catalog: catalog),
    ProfileFeature(),
    DetailsFeature(catalog: catalog),
], platform: platform)
```

```swift
struct RootView: View {
    @StateObject private var navigator = Navigator()
    private let host: FeatureHost
    // body: AppShell(navigator: navigator, host: host)
}
```

## 5. Файлы

### Android — создать

```
apps/android-phone/app/src/main/java/com/omp/phone/
├─ core/Navigator.kt
├─ ui/AppShell.kt
├─ ui/components/AppTopBar.kt
├─ ui/components/BottomTabBar.kt
├─ ui/components/MediaCard.kt
├─ ui/components/MediaRow.kt
├─ ui/components/SectionHeader.kt
├─ ui/components/Chip.kt
├─ ui/components/ActionButton.kt
├─ ui/components/EmptyState.kt
├─ ui/components/SkeletonCard.kt
├─ feature/search/SearchFeature.kt
├─ feature/search/SearchScreen.kt
├─ feature/library/LibraryFeature.kt
├─ feature/library/LibraryScreen.kt
├─ feature/profile/ProfileFeature.kt
├─ feature/profile/ProfileScreen.kt
├─ feature/details/DetailsFeature.kt
└─ feature/details/DetailsScreen.kt
```

### Android — изменить

```
MainActivity.kt
app/src/main/AndroidManifest.xml    (screenOrientation="portrait", configChanges)
core/FeatureModule.kt              (route с Navigator)
core/AppContainer.kt               (если нужно — навигатор/регистрация модулей)
feature/home/HomeScreen.kt         (баннер, компоненты, onSelect → details)
data/Catalog.kt
data/CatalogRepository.kt
app/src/main/res/values/strings.xml (новые строки)
```

### iOS — создать

```
apps/ios/OMP/Core/Navigator.swift
apps/ios/OMP/App/AppShell.swift
apps/ios/OMP/Design/Components/AppTopBar.swift
apps/ios/OMP/Design/Components/BottomTabBar.swift
apps/ios/OMP/Design/Components/MediaCard.swift
apps/ios/OMP/Design/Components/MediaRow.swift
apps/ios/OMP/Design/Components/SectionHeader.swift
apps/ios/OMP/Design/Components/Chip.swift
apps/ios/OMP/Design/Components/ActionButton.swift
apps/ios/OMP/Design/Components/EmptyState.swift
apps/ios/OMP/Design/Components/SkeletonCard.swift
apps/ios/OMP/Feature/Search/SearchFeature.swift
apps/ios/OMP/Feature/Search/SearchView.swift
apps/ios/OMP/Feature/Library/LibraryFeature.swift
apps/ios/OMP/Feature/Library/LibraryView.swift
apps/ios/OMP/Feature/Profile/ProfileFeature.swift
apps/ios/OMP/Feature/Profile/ProfileView.swift
apps/ios/OMP/Feature/Details/DetailsFeature.swift
apps/ios/OMP/Feature/Details/DetailsView.swift
```

### iOS — изменить

```
OMP/App/RootView.swift
OMP/Core/FeatureModule.swift
OMP/Core/AppContainer.swift
OMP/Feature/Home/HomeView.swift
OMP/Data/Catalog.swift
OMP/Data/CatalogRepository.swift
OMP/Resources/Info.plist            (только портрет, UIRequiresFullScreen)
Tests/OmpTests/FeatureHostTests.swift
```

### Общее — изменить

```
packages/design/tokens/base.json     (только при необходимости)
packages/design/tokens/themes/mobile.json
tools/new-module.mjs                 (шаблоны android-phone и ios под новый route)
docs/MOBILE_DESIGN.md                (карта экранов, компоненты, планшет, только портрет)
```

## 6. Дизайн-правила

- Все цвета/размеры — из `OmpTokens`. В экранах и компонентах запрещены
  `#RRGGBB`, `Color(0x...)`, `UIColor(red:green:blue:)`, литералы `dp/pt`.
  Исключение — генерируемые файлы.
- Типографика: системный шрифт; размеры из `font.size-*`; веса —
  `weight-regular/medium/bold`.
- Скругления: `radius.sm` для чипов/бейджей, `radius.md` для карточек,
  `radius.lg` для баннеров.
- Отступы: `layout.screen-padding` по краям, `layout.row-gap` между рядами,
  `space.*` внутри.
- Фон — `color.bg`, поверхности — `color.surface` / `color.surface-raised`,
  акцент — `color.accent`, текст — `color.text` / `color.text-muted`.
- Минимальная зона нажатия: 48dp (Android) / 44pt (iOS); карточки заведомо больше.
- Анимации минимальные, длительности — `motion.fast/normal`, кривая — `motion.ease`.
- Никаких иконок и картинок: постеры — градиент из токенов + инициал названия.
- Тёмная тема единственная.
- Только вертикальная композиция: экран проектируется под портрет (9:16–3:4),
  горизонтальные скроллы допустимы только внутри рядов карточек. Ландшафтных
  вариантов и «широких» раскладок нет.

## 7. Ограничения

Нельзя:

- добавлять зависимости (Gradle/Maven/SPM/CocoaPods), использовать Navigation
  Compose, `NavigationStack` (iOS 16) и material-icons;
- менять Android TV, webOS, Tizen, `.github/`, `tools/build-web.mjs`,
  `tools/gen-tokens.mjs` (кроме случая, когда новый токен требует правки
  генератора — тогда минимально и с обоснованием);
- менять bundle id / applicationId / `project.yml`-схему сборки без нужды;
- добавлять ландшафтные раскладки, двухпанельные layout (список и детали рядом),
  `NavigationSplitView` и любые проверки ориентации — шаблон только портретный;
- править сгенерированные файлы (`build/`, `Design/Generated/`);
- коммитить сгенерированные артефакты;
- переписывать чужие файлы «заодно» — только необходимое.

Если у модели нет доступа к репозиторию: создавай файлы по указанным путям с
нуля, соблюдая контракты и токены из этого задания. Не выдумывай существующий
код, который не описан здесь.

## 8. Критерии приёмки

- [ ] обе платформы собираются (или отчёт честно объясняет, что сборка недоступна);
- [ ] 5 экранов и 4 вкладки на обеих платформах;
- [ ] навигация: вкладки, push/pop деталей, Back (Android) и кнопка «назад» (iOS);
- [ ] компоненты из раздела 3.3 — отдельными файлами, используются на обоих экранах;
- [ ] состояния loading/empty/error реализованы и вызваны хотя бы по одному разу;
- [ ] планшет: масштаб `tablet-scale`, ограничение ширины, 4 колонки в сетках;
- [ ] портретная ориентация зафиксирована: Android — `screenOrientation="portrait"`
  и `resizeableActivity="false"`; iOS — только `UIInterfaceOrientationPortrait`
  (без upside-down) + `UIRequiresFullScreen` (Split View на iPad выключен);
- [ ] поворот не меняет раскладку; в коде нет веток по ориентации и ландшафтных
  размеров;
- [ ] нет хардкода цветов/размеров (проверка командой из раздела 9);
- [ ] `npm run pr` проходит;
- [ ] обновлены `tools/new-module.mjs`, тесты iOS, `docs/MOBILE_DESIGN.md`;
- [ ] внешний вид и структура Android/iOS совпадают (сверка по таблице
  соответствий в `docs/MOBILE_DESIGN.md`).

## 9. Проверка

```bash
npm run tokens
npm run pr

# хардкод цветов в мобильном коде (должно быть пусто)
grep -rnE "#[0-9a-fA-F]{6}" apps/android-phone/app/src/main/java | grep -v Generated
grep -rn "Color(0x" apps/android-phone/app/src/main/java | grep -v Tokens.kt

# портретная ориентация
grep -n "screenOrientation" apps/android-phone/app/src/main/AndroidManifest.xml
grep -A4 "UISupportedInterfaceOrientations" apps/ios/OMP/Resources/Info.plist
grep -n "UIRequiresFullScreen" apps/ios/OMP/Resources/Info.plist

# Android (нужен Android SDK)
cd apps/android-phone && gradle :app:assembleDebug

# iOS (только macOS)
cd apps/ios && xcodegen generate
xcodebuild -project OMP.xcodeproj -scheme OMP \
  -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build
```

Если инструмента нет — **не выдумывай вывод команд**. Напиши, что проверить не
удалось и что именно нужно проверить человеку.

## 10. Формат отчёта

Ответь ровно в такой структуре:

```markdown
## Итог
1–3 предложения: что сделано.

## Экраны и навигация
Кратко: вкладки, переходы, Back, состояния. Подтверди, что шаблон только
портретный и ориентация зафиксирована на обеих платформах.

## Изменённые/созданные файлы
Список путей (сгруппировать: Android / iOS / общее).

## Токены
Добавленные токены и зачем (или «не добавлялись»).

## Проверка
Команды и фактический результат (или «не выполнялось: нет тулчейна»).

## Решения и компромиссы
2–5 пунктов: что выбрал и почему (например, как реализована навигация).

## Что не входит / риски
Что осталось за рамками MVP и где может понадобиться доработка.
```

## 11. Что НЕ входит

- реальный API, авторизация, кэш, офлайн;
- воспроизведение видео и плеер;
- локализация (строки можно оставлять на русском);
- иконки приложения, splash, store-ассеты;
- аналитика, логирование, обработка ошибок сети;
- unit/UI-тесты новых экранов (кроме обновления существующего теста FeatureHost);
- доступность сверх базовой (labels/roles и минимальные зоны нажатия — по
  возможности).

## 12. Порядок работы

1. Прочитай `docs/MOBILE_DESIGN.md`, `docs/CONVENTIONS.md`, текущие
   `FeatureModule`/`FeatureHost`, `HomeScreen`/`HomeView`, `data/*`.
2. Введи контракты навигации (раздел 4), зафиксируй портретную ориентацию
   (раздел 3.6) и обнови все вызовы — проект должен оставаться согласованным на
   каждом шаге.
3. Сделай компоненты, затем экраны, затем планшет и состояния.
4. Обнови генератор модулей, тесты iOS и документацию.
5. Прогони проверки из раздела 9 и отчитайся по форме из раздела 10.

Работай в ветке `feat/mobile-template`, не смешивай с другими изменениями.
