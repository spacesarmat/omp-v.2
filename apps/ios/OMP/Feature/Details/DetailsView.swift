import SwiftUI

/// Details of one title, resolved from Navigator.currentArg:
/// hero 16:9 -> name -> meta (year | genre | "<rating> of 10") -> two actions ->
/// description -> episodes (when the title is a series) -> tape "Similar titles".
///
/// States: loading (hero is a skeleton until Load is tapped), error (currentArg does
/// not resolve in the catalog — reachable from saved ids that left the catalog).
/// Mirrors feature/details/DetailsScreen.kt.
struct DetailsView: View {
    let catalog: CatalogRepository
    let navigator: Navigator

    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @State private var ready = false

    private var scale: CGFloat {
        horizontalSizeClass == .regular ? OmpTokens.OmpLayout.tabletScale : 1
    }

    var body: some View {
        let item = catalog.title(id: navigator.currentArg ?? "")

        return VStack(alignment: .leading, spacing: OmpTokens.OmpLayout.rowGap * scale) {
            if item == nil {
                EmptyState(
                    title: S.detailsMissingTitle(),
                    description: S.detailsMissingText(),
                    scale: scale,
                    danger: true
                )
            } else if let item = item {
                if ready {
                    MediaCard(item: item, scale: scale, wide: true, fillWidth: true)
                } else {
                    SkeletonCard(scale: scale, wide: true)
                        .frame(maxWidth: .infinity)
                }

                Text(item.name)
                    .font(OmpTheme.headline())
                    .foregroundColor(OmpTheme.text)

                Text(metaLine(item))
                    .font(OmpTheme.meta())
                    .foregroundColor(OmpTheme.textMuted)

                HStack(spacing: OmpTokens.OmpSpace.s3 * scale) {
                    ActionButton(
                        label: S.detailsActionPlay(),
                        scale: scale,
                        enabled: ready,
                        onClick: {}
                    )
                    ActionButton(
                        label: S.detailsActionSave(),
                        scale: scale,
                        variant: .secondary,
                        onClick: { _ = catalog.toggleSaved(id: item.id) }
                    )
                    Spacer(minLength: 0)
                }

                Text(item.description)
                    .font(OmpTheme.body())
                    .foregroundColor(OmpTheme.textMuted)
                    .frame(maxWidth: .infinity, alignment: .leading)

                if item.isSeries {
                    SectionHeader(title: S.detailsEpisodes(), scale: scale)
                    // Episode ids are synthetic and do not resolve in the catalog, so
                    // this tape stays inert (Android passes an empty onSelect too).
                    DetailsTape(items: catalog.episodes(id: item.id), scale: scale)
                }

                SectionHeader(title: S.detailsSimilar(), scale: scale)
                let similar = catalog.similar(id: item.id)
                if similar.isEmpty {
                    Text(S.detailsSimilarEmpty())
                        .font(OmpTheme.label())
                        .foregroundColor(OmpTheme.textMuted)
                } else {
                    DetailsTape(items: similar, scale: scale) { target in
                        navigator.open(path: "details", arg: target.id)
                    }
                }

                if !ready {
                    SectionHeader(
                        title: S.detailsLoading(),
                        scale: scale,
                        actionLabel: S.actionLoad(),
                        onAction: { ready = true }
                    )
                }
            }
        }
        .padding(.horizontal, OmpTokens.OmpLayout.screenPadding * scale)
        .padding(.top, OmpTokens.OmpSpace.s5 * scale)
        .padding(.bottom, OmpTokens.OmpSpace.s6 * scale)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// Meta line: year | genre | "<rating> of 10" (missing parts are skipped).
    private func metaLine(_ item: Title) -> String {
        let parts = [item.year, item.genre, item.rating.map { S.detailsRating($0) }]
            .compactMap { it in it }
        return parts.joined(separator: S.detailsMetaJoin())
    }
}

/// Horizontal tape of cards inside details (episodes / similar), without a heading.
private struct DetailsTape: View {
    let items: [Title]
    var scale: CGFloat = 1
    var onSelect: (Title) -> Void = { _ in }

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: OmpTokens.OmpSpace.s3 * scale) {
                ForEach(items) { item in
                    MediaCard(item: item, scale: scale, onSelect: onSelect)
                        .frame(width: OmpTokens.OmpLayout.cardWidth * scale)
                }
            }
        }
    }
}
