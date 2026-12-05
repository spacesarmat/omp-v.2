import SwiftUI

/// Library screen: grid of saved titles with a counter. State: empty (EmptyState).
/// A saved id that left the catalog renders through EmptyState(danger: true), so the
/// error state is reachable here too (mirrors LibraryScreen.kt).
struct LibraryView: View {
    let catalog: CatalogRepository
    let navigator: Navigator

    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    private var scale: CGFloat {
        horizontalSizeClass == .regular ? OmpTokens.OmpLayout.tabletScale : 1
    }

    /// Tablet: four columns, phone: two (docs/MOBILE_DESIGN.md).
    private var columns: Int {
        horizontalSizeClass == .regular ? 4 : 2
    }

    var body: some View {
        let saved = catalog.savedTitles()
        let present = saved.filter { item in !item.missingFromCatalog }
        let missing = saved.filter { item in item.missingFromCatalog }

        return VStack(alignment: .leading, spacing: OmpTokens.OmpLayout.rowGap * scale) {
            SectionHeader(title: S.librarySaved(), scale: scale, counter: saved.count)

            if saved.isEmpty {
                EmptyState(
                    title: S.libraryEmptyTitle(),
                    description: S.libraryEmptyHint(),
                    scale: scale
                )
            } else {
                CardGrid(columns: columns, items: present, scale: scale) { target in
                    navigator.open(path: "details", arg: target.id)
                }

                ForEach(missing) { item in
                    EmptyState(
                        title: item.name,
                        description: S.libraryMissing(),
                        scale: scale,
                        danger: true
                    )
                }
            }
        }
        .padding(.horizontal, OmpTokens.OmpLayout.screenPadding * scale)
        .padding(.top, OmpTokens.OmpSpace.s5 * scale)
        .padding(.bottom, OmpTokens.OmpSpace.s6 * scale)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
