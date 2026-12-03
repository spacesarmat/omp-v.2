import SwiftUI

/// New screen: whole catalog newest-first (year descending — honest demo ordering
/// until a real release-date source appears). Two columns on a phone, four on a
/// tablet (docs/MOBILE_DESIGN.md). Mirrors NewScreen.kt on Android.
struct NewView: View {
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
        let all = catalog.allTitles()

        return VStack(alignment: .leading, spacing: OmpTokens.OmpLayout.rowGap * scale) {
            SectionHeader(title: S.newTitle(), scale: scale, counter: all.count)

            if all.isEmpty {
                EmptyState(
                    title: S.newEmptyTitle(),
                    description: S.newEmptyHint(),
                    scale: scale
                )
            } else {
                CardGrid(columns: columns, items: all, scale: scale) { target in
                    navigator.open(path: "details", arg: target.id)
                }
            }
        }
        .padding(.horizontal, OmpTokens.OmpLayout.screenPadding * scale)
        .padding(.top, OmpTokens.OmpSpace.s5 * scale)
        .padding(.bottom, OmpTokens.OmpSpace.s6 * scale)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
