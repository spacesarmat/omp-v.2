import SwiftUI

/// Visual role of an action: primary is the main action, secondary a support one.
enum ActionVariant {
    case primary
    case secondary
}

/// Action button (details screen: play / save; home and details: load).
/// Height comes from space.s7 (mobile theme: 48), so the touch target is met
/// without a literal size (mirrors ui/components/ActionButton.kt).
struct ActionButton: View {
    let label: String
    var scale: CGFloat = 1
    var variant: ActionVariant = .primary
    var enabled: Bool = true
    var onClick: () -> Void = {}

    var body: some View {
        let fill = variant == .primary ? OmpTheme.accent : OmpTheme.surfaceRaised
        let content = variant == .primary ? Color(uiColor: OmpTokens.OmpColor.bg) : OmpTheme.text

        // Height and background live inside the label so the tappable area equals
        // the drawn pill; contentShape(Rectangle()) makes the whole rect tappable.
        Button(action: onClick) {
            Text(label)
                .font(OmpTheme.meta())
                .foregroundColor(enabled ? content : OmpTheme.textMuted)
                .padding(.horizontal, OmpTokens.OmpSpace.s3 * scale)
                .padding(.vertical, OmpTokens.OmpSpace.s1 * scale)
                .frame(height: OmpTokens.OmpSpace.s7 * scale)
                .background(fill)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .cornerRadius(OmpTokens.OmpRadius.sm)
        .accessibilityLabel(label)
    }
}
