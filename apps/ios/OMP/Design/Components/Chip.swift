import SwiftUI

/// Genre filter chip with a selected / unselected look; tapping toggles the selection
/// in the screen, the chip itself only draws state (mirrors ui/components/Chip.kt).
struct Chip: View {
    let label: String
    let selected: Bool
    var scale: CGFloat = 1
    var onToggle: () -> Void = {}

    var body: some View {
        let fill = selected ? OmpTheme.accent : OmpTheme.surfaceRaised
        let content = selected ? Color(uiColor: OmpTokens.OmpColor.bg) : OmpTheme.text

        Button(action: onToggle) {
            Text(label)
                .font(OmpTheme.meta())
                .foregroundColor(content)
                .padding(.horizontal, OmpTokens.OmpSpace.s3 * scale)
                .padding(.vertical, OmpTokens.OmpSpace.s1 * scale)
        }
        .buttonStyle(.plain)
        .frame(height: OmpTokens.OmpSpace.s7 * scale)
        .background(fill)
        .cornerRadius(OmpTokens.OmpRadius.sm)
    }
}
