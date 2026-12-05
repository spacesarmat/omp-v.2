import SwiftUI

/// Media card: gradient poster (no images in the template), initials placeholder,
/// name, subtitle, badge; tap -> callback (mirrors ui/components/MediaCard.kt).
///
/// Size comes from the caller (`size` for a fixed card in a tape, full column width
/// in a grid); proportions always come from tokens: 2:3 by default, 16:9 when `wide`.
struct MediaCard: View {
    let item: Title
    var scale: CGFloat = 1
    var wide: Bool = false
    var fillWidth: Bool = false
    var onSelect: (Title) -> Void = { _ in }

    var body: some View {
        let ratio = wide ? bannerRatio() : posterRatio()
        let width = fillWidth ? nil : OmpTokens.OmpLayout.cardWidth * scale

        ZStack(alignment: .topLeading) {
            RoundedRectangle(cornerRadius: OmpTokens.OmpRadius.md)
                .fill(
                    LinearGradient(
                        colors: [OmpTheme.surfaceRaised, OmpTheme.surface],
                        startPoint: .topLeading,
                        endPoint: .bottomTrailing
                    )
                )

            Text(initialsOf(item.name))
                .font(OmpTheme.title())
                .foregroundColor(OmpTheme.border)
                .lineLimit(1)
                .padding(OmpTokens.OmpSpace.s3 * scale)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)

            // dark gradient at the bottom so card texts stay legible
            RoundedRectangle(cornerRadius: OmpTokens.OmpRadius.md)
                .fill(
                    LinearGradient(
                        colors: [.clear, .clear, OmpTheme.overlay],
                        startPoint: .top,
                        endPoint: .bottom
                    )
                )

            VStack(alignment: .leading, spacing: 2) {
                Text(item.name)
                    .font(OmpTheme.meta())
                    .foregroundColor(OmpTheme.text)
                    .lineLimit(1)

                Text(item.subtitle)
                    .font(OmpTheme.label())
                    .foregroundColor(OmpTheme.textMuted)
                    .lineLimit(1)
            }
            .padding(OmpTokens.OmpSpace.s3 * scale)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomLeading)

            if let badge = item.badge {
                Text(badge)
                    .font(OmpTheme.label())
                    .foregroundColor(Color(uiColor: OmpTokens.OmpColor.bg))
                    .padding(.horizontal, OmpTokens.OmpSpace.s2)
                    .background(OmpTheme.accent)
                    .cornerRadius(OmpTokens.OmpRadius.sm)
                    .padding(OmpTokens.OmpSpace.s2 * scale)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topTrailing)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: OmpTokens.OmpRadius.md))
        .frame(width: width)
        .aspectRatio(ratio, contentMode: .fit)
        .onTapGesture { onSelect(item) }
    }
}

/// Initials (up to two letters) — placeholder for posters.
func initialsOf(_ name: String) -> String {
    // Word starts are scanned directly: `String.split` label overloads vary
    // between SDK versions, so no splitting is needed to take two initials.
    let space: Character = " "
    var initials = ""
    var inWord = false
    for character in name {
        if character == space {
            inWord = false
            continue
        }
        if inWord {
            continue
        }
        if initials.count >= 2 {
            break
        }
        initials += String(character)
        inWord = true
    }
    return initials
}
