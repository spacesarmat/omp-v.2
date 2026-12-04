import SwiftUI

/// Search screen: filter field, genre chips (client-side filtering of demo data),
/// results grid. States: empty (EmptyState) and results (mirrors SearchScreen.kt).
struct SearchView: View {
    let catalog: CatalogRepository
    let navigator: Navigator

    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @State private var picked: [String] = []

    private var scale: CGFloat {
        horizontalSizeClass == .regular ? OmpTokens.OmpLayout.tabletScale : 1
    }

    /// Tablet: four columns, phone: two (docs/MOBILE_DESIGN.md).
    private var columns: Int {
        horizontalSizeClass == .regular ? 4 : 2
    }

    var body: some View {
        let all = catalog.search(query: "")
        let genres = Array(Set(all.compactMap { item in item.genre })).sorted()
        let chipRows = Array(genres.chunked(by: 3))
        let results = all.filter { item in
            // empty when NOT a single picked genre equals this item's genre; with
            // several picked genres the old first()-based logic showed nothing.
            // (One item carries at most one genre, so >1 picked genres still give
            // an empty list by design — intersection semantics, see thread.)
            picked.filter { selected in selected != item.genre }.isEmpty
        }

        return VStack(alignment: .leading, spacing: OmpTokens.OmpLayout.rowGap * scale) {
            // Filter field placeholder: shows the picked genres (no keyboard in the template).
            RoundedRectangle(cornerRadius: OmpTokens.OmpRadius.sm)
                .fill(OmpTheme.surfaceRaised)
                .frame(height: OmpTokens.OmpSpace.s7 * scale)
                .overlay(
                    Text(picked.isEmpty ? S.searchFieldHint() : picked.joined(separator: ", "))
                        .font(OmpTheme.meta())
                        .foregroundColor(OmpTheme.textMuted)
                        .lineLimit(1)
                        .padding(.horizontal, OmpTokens.OmpSpace.s3 * scale),
                    alignment: .leading
                )

            SectionHeader(title: S.searchFilters(), scale: scale)

            ForEach(0..<chipRows.count) { row in
                HStack(spacing: OmpTokens.OmpSpace.s2 * scale) {
                    ForEach(0..<chipRows[row].count) { col in
                        let genre = chipRows[row][col]
                        Chip(
                            label: genre,
                            selected: picked.contains(genre),
                            scale: scale,
                            onToggle: { toggle(genre) }
                        )
                    }
                    Spacer(minLength: 0)
                }
            }

            SectionHeader(title: S.searchResults(), scale: scale, counter: results.count)

            if results.isEmpty {
                EmptyState(
                    title: S.searchEmptyTitle(),
                    description: S.searchEmptyHint(),
                    scale: scale
                )
            } else {
                CardGrid(columns: columns, items: results, scale: scale) { target in
                    navigator.open(path: "details", arg: target.id)
                }
            }
        }
        .padding(.horizontal, OmpTokens.OmpLayout.screenPadding * scale)
        .padding(.top, OmpTokens.OmpSpace.s5 * scale)
        .padding(.bottom, OmpTokens.OmpSpace.s6 * scale)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func toggle(_ genre: String) {
        if picked.contains(genre) {
            picked = picked.filter { it in it != genre }
        } else {
            picked.append(genre)
        }
    }
}

private extension Array {
    /// Chunks for chip rows (a layout detail of the screen, not a magic number in views).
    func chunked(by size: Int) -> [[Element]] {
        guard !isEmpty else { return [] }
        var result: [[Element]] = []
        var index = 0
        while index < count {
            let end = Swift.min(index + size, count)
            result.append(Array(self[index..<end]))
            index += size
        }
        return result
    }
}
