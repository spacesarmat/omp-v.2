import SwiftUI

/// Section heading with an optional counter and an optional action; used by every
/// screen above lists and grids (mirrors ui/components/SectionHeader.kt).
struct SectionHeader: View {
    let title: String
    var scale: CGFloat = 1
    var counter: Int? = nil
    var actionLabel: String? = nil
    var onAction: () -> Void = {}

    var body: some View {
        HStack(alignment: .center, spacing: 0) {
            Text(title)
                .font(OmpTheme.title())
                .foregroundColor(OmpTheme.text)
                .lineLimit(1)
                .truncationMode(.tail)

            if let counter = counter {
                Text(S.sectionCounter(counter))
                    .font(OmpTheme.meta())
                    .foregroundColor(OmpTheme.textMuted)
                    .padding(.leading, OmpTokens.OmpSpace.s3 * scale)
            }

            Spacer(minLength: 0)

            if let actionLabel = actionLabel {
                ActionButton(
                    label: actionLabel,
                    scale: scale,
                    variant: .secondary,
                    onClick: onAction
                )
            }
        }
        .frame(maxWidth: .infinity)
    }
}
