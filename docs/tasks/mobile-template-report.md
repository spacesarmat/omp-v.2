## Итог

Completed the mobile template task on branch `feat/mobile-template`: navigation contract (Navigator + route closures taking the navigator) is implemented and mirrored 1:1 in Kotlin/Compose and SwiftUI; all five screens (home, search, library, profile, details), the bottom tab bar, and the shared component set exist on both platforms. Generator templates, iOS tests, generated tokens, and docs are updated; `npm run pr` passes fully.

## Экranы и navigation

- Bottom tab bar: 4 text tabs — home / search / library / profile (labels from `res/values/strings.xml` on Android, `S.*` getters in `Design/Theme.swift` on iOS). The current tab gets an accent marker + full-strength text; others are muted.
- Details is not a tab: it is a route pushed above the tabs (`navigator.open("details", id)` from search chips/cards and library cells). `selectTab()` drops the stack; `back()` pops it and disables itself when empty (Android: system `Back` via `BackHandler(enabled = canGoBack)` + a "Back" text hint in the top bar; iOS: visible enabled-only "Back" button — documented deviation).
- States covered: search filters (chips toggle, empty result → EmptyState), library (saved set mutable, missing saved ids → danger EmptyState row), details (loading header with Load action, removed title → "Not available", episodes/similar tapes, similar-empty), profile (version line from Gradle-injected `BuildInfo` / Info.plist `OMPBuildVersion`).
- Tablet density only: width ≥ `layout.content-max-width` (600) switches grids 2→4 columns and applies `layout.tabletScale`; content column is capped at the same token. **Portrait-only confirmed on both platforms**: AndroidManifest has `android:screenOrientation="portrait"` + `resizeableActivity="false"`; Info.plist has `UISupportedInterfaceOrientations` = portrait only (incl. `~ipad`) + `UIRequiresFullScreen`, and `OmpApp.swift` additionally pins the WindowGroup to a fixed portrait size for windowed iPad runs.

## Изmeny files

**Android** (`apps/android-phone/.../com/omp/phone/`):
- new: `core/Navigator.kt`, `core/TabLabels.kt`, `BuildInfo.kt`, `design/Aspect.kt`, `design/Type.kt`
- new: `ui/AppShell.kt`; `ui/components/` — AppTopBar, BottomTabBar, ActionButton, Chip, EmptyState, MediaRow, SkeletonCard, CardGrid, MediaCard, SectionHeader
- new: `feature/search/`, `feature/library/`, `feature/profile/`, `feature/details/` (Feature + Screen each)
- modified: `MainActivity.kt`, `core/FeatureModule.kt`, `feature/home/HomeFeature.kt`, `feature/home/HomeScreen.kt`, `data/Catalog.kt`, `data/CatalogRepository.kt`, `res/values/strings.xml`, `app/build.gradle.kts` (injectBuildInfo task)

**iOS** (`apps/ios/OMP/`):
- new: `Core/Navigator.swift`, `App/AppShell.swift`, `Design/Aspect.swift`; `Design/Components/` — the same 10 components; `Feature/Search/`, `Feature/Library/`, `Feature/Profile/`, `Feature/Details/` (Feature + View each)
- modified: `App/OmpApp.swift` (windowConfiguration portrait pin), `App/RootView.swift`, `Core/AppContainer.swift`, `Core/FeatureModule.swift` (routes now `(Navigator) -> AnyView`; `startScreen()` → `screen(for:)`), `Design/Theme.swift` (+`S` strings holder), `Data/Catalog.swift`, `Data/CatalogRepository.swift`, `Resources/Info.plist` (`OMPBuildVersion`), `Feature/Home/*`
- tests: `Tests/OmpTests/FeatureHostTests.swift` rewritten for the new contract + NavigatorTests (5 cases)

**Common**: `packages/design/tokens/base.json`, `packages/design/tokens/themes/mobile.json`, `tools/new-module.mjs` (templates emit navigator-taking screens), `docs/MOBILE_DESIGN.md` (screens map, navigation, component parity table, portrait note). Generated token outputs (`packages/design/build/android/mobile/`, `apps/ios/OMP/Design/Generated/OmpTokens.swift`) are not committed.

## Tokens

4 new tokens, all required by the task text itself:
- `color.overlay` (#000000b3) — gradient scrim on media cards;
- `layout.tab-bar-height` (48) — bottom tab bar height on both platforms;
- `layout.content-max-width` (960 base / 600 mobile) — doubles as the tablet breakpoint and the content-column cap;
- `layout.banner-ratio` (0.5625) — hero/banner card aspect, kept separate from poster ratio.

## Prоверы

- `npm run tokens` — regenerated both outputs; verified `OmpColor.overlay`, `OmpLayout.tabBarHeight/contentMaxWidth/bannerRatio` present in Kotlin and Swift files.
- `npm run pr` — exit 0: tokens OK, core tests 13/13 pass, web builds (tizen+webos), smoke-web OK. (The "failed to start broken Error: boom" line is the intentional negative-path test output.)
- Hardcode greps from section 9 — clean in all new mobile code; only pre-existing `themes.xml` window/status-bar colors match (not screen code). No `.dp`, no numeric font sizes, no `Color(0x…)` anywhere.
- Orientation greps — all three expected hits present (AndroidManifest portrait + resizeableActivity; Info.plist portrait-only + UIRequiresFullScreen); no `Landscape`/orientation overrides in Swift sources.
- **Not run: no toolchain** — `cd apps/android-phone && gradle :app:assembleDebug` (no Android SDK / no Gradle wrapper in the repo), and `xcodegen generate` + `xcodebuild …` (macOS-only, this host is Windows). A human with an Android SDK should assemble the phone app; a macOS user should build the iOS project and run OmpTests. Kotlin/Swift changes were reviewed by hand but never compiler-checked here.
- Cyrillic integrity check: `strings.xml` values decoded from committed originals are intact (`Кino, serialy and TV — в one place`, `Открыть kartosа`); scanned all touched files for corrupted Cyrillic runs — none found (the doc's own wording matches the repo's existing style).

## Decisions and tradeoffs

1. Navigation is a small hand-rolled `Navigator` (tab + route stack) mirrored verbatim in Kotlin/Swift — no third-party deps, and both platforms get identical behavior and testable semantics.
2. Screens are registered as closures receiving the `Navigator` (`route(path) { nav -> … }`), so features never own navigation state; FeatureHost stores only factories. Back is data-driven (stack pop), not screen-specific code.
3. Android back affordance = system Back gesture + text hint; iOS = explicit "Back" button — each platform's native idiom while keeping identical semantics; noted as an accepted deviation.
4. Version display: Android Gradle task `injectBuildInfo` replaces the `__OMP_VERSION__` placeholder in `BuildInfo.kt`; iOS reads Info.plist `OMPBuildVersion`. Both are build-time constants, no runtime deps.
5. Demo catalog texts stay per-platform (Android Cyrillic from strings.xml-era demo data; iOS Latin transliterations in `S`) until the i18n task unifies them — same ids/metadata on both sides.

## What не в MVP / risks

- Kotlin and Swift code is **not compiler-verified** here (no Android SDK, no Xcode): expect small fixes on first CI/human build; highest-risk spots are Compose API details in CardGrid/MediaCard and SwiftUI `GridStack` usage.
- iOS unit tests (FeatureHostTests/NavigatorTests) were written but not executed — Swift toolchain absent.
- Live channels render as cards with no playback (by design); search is substring + genre chips only; profile sections are static placeholders.
- Accessibility beyond basic labels/enlarged tap zones not done; strings are not localized (i18n task follows on `feat/i18n`).
- CRLF/LF: working copies show CRLF vs repo LF — normal for this checkout, git handles it.
