import SwiftUI

/// Results grid: two columns on a phone, four on a tablet (docs/MOBILE_DESIGN.md).
/// Shared by Search and Library screens so the layouts stay identical.
struct CardGrid: View {
    let columns: Int
    let items: [Title]
    var scale: CGFloat = 1
    var onSelect: (Title) -> Void = { _ in }

    var body: some View {
        // SwiftUI has no GridStack: a LazyVGrid with one flexible track per column
        // lays the same tape out, and rows appear as needed.
        let gap = OmpTokens.OmpSpace.s2 * scale

        return LazyVGrid(
            columns: Array(
                repeating: GridItem(.flexible(), spacing: gap),
                count: max(1, columns)
            ),
            spacing: gap
        ) {
            ForEach(0..<items.count) { index in
                MediaCard(item: items[index], scale: scale, fillWidth: true, onSelect: onSelect)
            }
        }
    }
}
