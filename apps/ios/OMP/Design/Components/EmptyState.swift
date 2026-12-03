import SwiftUI

/// Block for an empty list (no saved items, no search results) and, with `danger = true`,
/// for an error (title not available). Heading + explanation + optional action, so both
/// states look like the same component (mirrors ui/components/EmptyState.kt).
struct EmptyState: View {
    let title: String
    let description: String
    var scale: CGFloat = 1
    var danger: Bool = false
    var actionLabel: String? = nil
    var onAction: () -> Void = {}

    var body: some View {
        VStack(alignment: .leading, spacing: OmpTokens.OmpSpace.s2 * scale) {
            Text(title)
                .font(OmpTheme.title())
                .foregroundColor(danger ? OmpTheme.danger : OmpTheme.text)
                .lineLimit(1)

            Text(description)
                .font(OmpTheme.meta())
                .foregroundColor(OmpTheme.textMuted)
                .frame(maxWidth: .infinity, alignment: .leading)

            if let actionLabel = actionLabel {
                ActionButton(
                    label: actionLabel,
                    scale: scale,
                    variant: .secondary,
                    onClick: onAction
                )
            }
        }
        .padding(OmpTokens.OmpSpace.s3 * scale)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
