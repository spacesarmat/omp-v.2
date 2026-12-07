import SwiftUI

/// Bottom bar with the five tabs of the template: text labels only (no icons —
/// Android has no icon dependency and parity matters more), equal widths, height
/// from layout.tab-bar-height, so the touch target is met (mirrors BottomTabBar.kt).
struct BottomTabBar: View {
    let tab: AppTab
    var scale: CGFloat = 1
    var onSelect: (AppTab) -> Void = { _ in }

    private static let tabs: [AppTab] = Array(AppTab.allCases)

    var body: some View {
        HStack(alignment: .center, spacing: 0) {
            ForEach(Self.tabs, id: \.self) { item in
                tabCell(item)
            }
        }
        .frame(height: OmpTokens.OmpLayout.tabBarHeight * scale)
        .background(OmpTheme.surface)
    }

    private func tabCell(_ item: AppTab) -> some View {
        let isCurrent = item == tab
        return Button(action: { onSelect(item) }) {
            ZStack(alignment: .bottom) {
                if isCurrent {
                    // marker of the selected tab: accent line at the bottom
                    Rectangle()
                        .fill(OmpTheme.accent)
                        .frame(height: max(2, OmpTokens.OmpFocus.ringWidth))
                }

                Text(Self.label(for: item))
                    .font(OmpTheme.meta())
                    .foregroundColor(isCurrent ? OmpTheme.text : OmpTheme.textMuted)
                    .lineLimit(1)
                    .padding(.bottom, OmpTokens.OmpSpace.s3 * scale)
            }
        }
        .buttonStyle(.plain)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .contentShape(Rectangle())
    }

    private static func label(for tab: AppTab) -> String {
        switch tab {
        case .home: return S.tabHome()
        case .search: return S.tabSearch()
        case .newTab: return S.tabNew()
        case .library: return S.tabLibrary()
        case .settings: return S.tabSettings()
        }
    }
}
