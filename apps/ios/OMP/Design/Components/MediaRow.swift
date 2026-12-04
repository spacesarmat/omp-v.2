import SwiftUI

/// Section with a heading and a horizontally scrollable tape of cards; card size comes
/// from layout.card-* tokens, spacing from space.* tokens (mirrors ui/components/MediaRow.kt).
struct MediaRow: View {
    let row: Row
    var scale: CGFloat = 1
    var onSelect: (Title) -> Void = { _ in }

    var body: some View {
        VStack(alignment: .leading, spacing: OmpTokens.OmpSpace.s2 * scale) {
            Text(row.title)
                .font(OmpTheme.title())
                .foregroundColor(OmpTheme.text)
                .lineLimit(1)
                .truncationMode(.tail)

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: OmpTokens.OmpSpace.s3 * scale) {
                    ForEach(row.items) { item in
                        MediaCard(
                            item: item,
                            scale: scale,
                            onSelect: onSelect
                        )
                    }
                }
                .padding(.vertical, OmpTokens.OmpSpace.s1)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
