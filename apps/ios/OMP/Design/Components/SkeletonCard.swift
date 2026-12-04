import SwiftUI

/// Placeholder shown while a poster is not loaded: no images, no animation, and the
/// same box (tokens only) as the real card, so nothing jumps on load
/// (mirrors ui/components/SkeletonCard.kt).
struct SkeletonCard: View {
    var scale: CGFloat = 1
    var wide: Bool = false

    var body: some View {
        let ratio = wide ? bannerRatio() : posterRatio()

        RoundedRectangle(cornerRadius: OmpTokens.OmpRadius.md)
            .fill(OmpTheme.surface)
            .overlay(
                VStack(spacing: OmpTokens.OmpSpace.s2 * scale) {
                    Capsule()
                        .fill(OmpTheme.border)
                        .frame(width: 100, height: max(2, OmpTokens.OmpFocus.ringWidth))

                    Capsule()
                        .fill(OmpTheme.border)
                        .frame(width: 64, height: max(2, OmpTokens.OmpFocus.ringWidth))
                }
                // the placeholder lines live inside a token-sized inset, so no
                // literal box sizes appear here
                .padding(OmpTokens.OmpSpace.s3 * scale)
            )
            .aspectRatio(ratio, contentMode: .fit)
    }
}
