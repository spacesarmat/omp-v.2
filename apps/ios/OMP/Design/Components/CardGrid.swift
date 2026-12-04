import SwiftUI

/// Results grid: two columns on a phone, four on a tablet (docs/MOBILE_DESIGN.md).
/// Shared by Search and Library screens so the layouts stay identical.
struct CardGrid: View {
    let columns: Int
    let items: [Title]
    var scale: CGFloat = 1
    var onSelect: (Title) -> Void = { _ in }

    var body: some View {
        GridStack(rows: columnCount, columns: columns) { row, col in
            let index = row * columns + col
            if index < items.count {
                MediaCard(item: items[index], scale: scale, fillWidth: true, onSelect: onSelect)
                    .padding(OmpTokens.OmpSpace.s2 * scale)
            } else {
                Color.clear
            }
        }
    }

    private var columnCount: Int {
        (items.count + columns - 1) / max(1, columns)
    }
}
