import SwiftUI

/// Home screen of the template (mirrors feature/home/HomeScreen.kt):
/// welcome banner 16:9, rows of cards (continue watching, popular, channels).
///
/// States: loading — hero and row cards are skeletons until "Load" is tapped;
/// error — a row with no items renders through EmptyState(danger: true)
/// (live channels are out of the template: no streams).
struct HomeView: View {
    let rows: [Row]
    let navigator: Navigator

    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @State private var ready = false

    private var scale: CGFloat {
        horizontalSizeClass == .regular ? OmpTokens.OmpLayout.tabletScale : 1
    }

    var body: some View {
        VStack(alignment: .leading, spacing: OmpTokens.OmpLayout.rowGap * scale) {
            let hero = rows.first?.items.first

            if let hero = hero, ready {
                MediaCard(item: hero, scale: scale, wide: true, fillWidth: true) { target in
                    navigator.open(path: "details", arg: target.id)
                }
            } else {
                SkeletonCard(scale: scale, wide: true)
                    .frame(maxWidth: .infinity)
            }

            SectionHeader(
                title: S.homeSection(),
                scale: scale,
                actionLabel: S.actionLoad(),
                onAction: { ready = true }
            )

            if !ready {
                HStack(spacing: OmpTokens.OmpSpace.s3 * scale) {
                    ForEach(0..<3) { _ in
                        SkeletonCard(scale: scale)
                            .frame(width: OmpTokens.OmpLayout.cardWidth * scale)
                    }
                }
            } else {
                ForEach(rows) { row in
                    if row.items.isEmpty {
                        EmptyState(
                            title: row.title,
                            description: S.homeErrorLive(),
                            scale: scale,
                            danger: true
                        )
                    } else {
                        MediaRow(row: row, scale: scale) { item in
                            navigator.open(path: "details", arg: item.id)
                        }
                    }
                }
            }
        }
        .padding(.horizontal, OmpTokens.OmpLayout.screenPadding * scale)
        .padding(.top, OmpTokens.OmpSpace.s5 * scale)
        .padding(.bottom, OmpTokens.OmpSpace.s6 * scale)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
