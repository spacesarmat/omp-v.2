import SwiftUI

/// Heading of the screen with an optional text-only back control; the control
/// appears only when the navigator can go back (mirrors ui/components/AppTopBar.kt).
struct AppTopBar: View {
    let title: String
    let canGoBack: Bool
    var scale: CGFloat = 1
    var onBack: () -> Void = {}

    var body: some View {
        HStack(alignment: .center) {
            Text(title)
                .font(OmpTheme.title())
                .foregroundColor(OmpTheme.text)
                .lineLimit(1)
                .padding(.leading, OmpTokens.OmpLayout.screenPadding * scale)

            Spacer(minLength: 0)

            if canGoBack {
                ActionButton(
                    label: S.navBack(),
                    scale: scale,
                    variant: .secondary,
                    onClick: onBack
                )
                .padding(.trailing, OmpTokens.OmpLayout.screenPadding * scale)
            }
        }
        .frame(height: OmpTokens.OmpSpace.s7 * scale)
    }
}
