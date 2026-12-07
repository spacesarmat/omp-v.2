import SwiftUI

/// Theme of the app, from generated tokens.
///
/// Values come from packages/design (theme mobile) — the same ones the Android app
/// uses, so design changes happen in JSON, never in Swift code.
enum OmpTheme {
    static let background = Color(uiColor: OmpTokens.OmpColor.bg)
    static let surface = Color(uiColor: OmpTokens.OmpColor.surface)
    static let surfaceRaised = Color(uiColor: OmpTokens.OmpColor.surfaceRaised)
    static let text = Color(uiColor: OmpTokens.OmpColor.text)
    static let textMuted = Color(uiColor: OmpTokens.OmpColor.textMuted)
    static let accent = Color(uiColor: OmpTokens.OmpColor.accent)
    static let brand = Color(uiColor: OmpTokens.OmpColor.brand)
    static let border = Color(uiColor: OmpTokens.OmpColor.border)
    static let danger = Color(uiColor: OmpTokens.OmpColor.danger)
    static let overlay = Color(uiColor: OmpTokens.OmpColor.overlay)

    /// Typography from font tokens (Android uses design/Type.kt styles — same sizes/weights).
    static func headline() -> Font {
        Font.system(size: OmpTokens.OmpFont.sizeXl, weight: .bold)
    }

    static func title() -> Font {
        Font.system(size: OmpTokens.OmpFont.sizeLg, weight: .medium)
    }

    static func body() -> Font {
        Font.system(size: OmpTokens.OmpFont.sizeMd, weight: .regular)
    }

    static func meta() -> Font {
        Font.system(size: OmpTokens.OmpFont.sizeSm, weight: .medium)
    }

    static func label() -> Font {
        Font.system(size: OmpTokens.OmpFont.sizeXs, weight: .regular)
    }
}

/// Strings of the interface.
///
/// iOS has no resource bundle in this template (Android uses res/values/strings.xml);
/// labels live here as `static func` so there are no literals inside screen files —
/// they read like `S.tabHome()`. The i18n task (docs/tasks/i18n.md) replaces this
/// file with the localization catalog.
enum S {
    // shell / navigation
    static func homeTitle() -> String { "OMP" }
    static func homeSubtitle() -> String { "Кино, сериалы и ТВ — в одном месте" }
    static func detailsTitle() -> String { "Details" }
    static func tabHome() -> String { "Home" }
    static func tabSearch() -> String { "Search" }
    static func tabLibrary() -> String { "Library" }
    static func newTitle() -> String { "Новинки" }
    static func newEmptyTitle() -> String { "Новинки" }
    static func newEmptyHint() -> String { "Каталог пуст" }
    static func tabNew() -> String { "Новинки" }
    static func tabSettings() -> String { "Настройки" }
    static func navBack() -> String { "Back" }

    // shared
    static func actionLoad() -> String { "Load" }
    static func sectionCounter(_ count: Int) -> String { "\(count) item(s)" }

    // home
    static func homeSection() -> String { "Catalog" }
    static func homeErrorLive() -> String { "Live channels are not available in the template" }

    // search
    static func searchFieldHint() -> String { "Tap a genre chip to filter" }
    static func searchFilters() -> String { "Genres" }
    static func searchResults() -> String { "Results" }
    static func searchEmptyTitle() -> String { "Nothing found" }
    static func searchEmptyHint() -> String { "Try another word or remove a genre filter" }

    // library
    static func librarySaved() -> String { "Saved titles" }
    static func libraryEmptyTitle() -> String { "Library is empty" }
    static func libraryEmptyHint() -> String { "Use the save button on the details screen to add a title" }
    static func libraryMissing() -> String { "Removed from catalog" }

    // profile
    static func profileName() -> String { "OMP User" }
    static func profileAppTitle() -> String { "About the app" }
    static func profileAppText() -> String { "This is the mobile template of OMP: same screens on Android and iOS, portrait only." }
    static func profileSettingsTitle() -> String { "Settings" }
    static func profileSettingsText() -> String { "Language and density settings will come with i18n (docs/tasks/i18n.md)." }
    static func profileExitTitle() -> String { "Log out" }
    static func profileExitText() -> String { "Closing the app returns to the system." }
    static func profileVersionLabel() -> String { "Version" }

    // details
    static func detailsLoading() -> String { "Loading details..." }
    static func detailsMissingTitle() -> String { "Not available" }
    static func detailsMissingText() -> String { "This title was removed from the catalog." }
    static func detailsMetaJoin() -> String { " · " }
    static func detailsRating(_ rating: String) -> String { "\(rating) of 10" }
    static func detailsActionPlay() -> String { "Play" }
    static func detailsActionSave() -> String { "Save" }
    static func detailsEpisodes() -> String { "Episodes" }
    static func detailsSimilar() -> String { "Similar titles" }
    static func detailsSimilarEmpty() -> String { "No similar titles" }
}
