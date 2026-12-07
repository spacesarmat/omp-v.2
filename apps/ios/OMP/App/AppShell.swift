import SwiftUI

/// App shell: top bar, one screen resolved from FeatureHost against
/// Navigator.currentPath, bottom tab bar (mirrors ui/AppShell.kt on Android).
///
/// The navigator is an ObservableObject owned by RootView (@ObservedObject here), so
/// switching a tab or pushing/popping details re-renders this shell. Back handling
/// differs only where the platform demands it: Android uses system Back (BackHandler),
/// iOS shows a text "Back" control in the top bar — same state, same component.
struct AppShell: View {
    @ObservedObject var navigator: Navigator
    let host: FeatureHost

    var body: some View {
        GeometryReader { geo in
            let scale = tabletScaleFor(geo.size.width)
            let path = navigator.currentPath

            VStack(spacing: 0) {
                AppTopBar(
                    title: shellTitle(),
                    canGoBack: navigator.canGoBack,
                    scale: scale,
                    onBack: { navigator.back() }
                )

                // The content area scrolls (portrait height is variable — see
                // docs/MOBILE_DESIGN.md) and stays capped at layout.content-max-width,
                // centered: on iPad the phone layout is simply placed in the middle.
                if let factory = host.screen(for: path) {
                    ScrollView(.vertical, showsIndicators: false) {
                        factory(navigator)
                            .frame(width: min(geo.size.width, OmpTokens.OmpLayout.contentMaxWidth))
                    }
                    .frame(maxWidth: .infinity, alignment: .top)
                }

                BottomTabBar(
                    tab: navigator.tab,
                    scale: scale,
                    onSelect: { next in navigator.selectTab(next) }
                )
            }
        }
    }

    /// Label of the top bar: name of the tab, or the details label above the stack.
    private func shellTitle() -> String {
        if navigator.canGoBack { return S.detailsTitle() }
        switch navigator.tab {
        case .home: return S.tabHome()
        case .search: return S.tabSearch()
        case .newTab: return S.tabNew()
        case .library: return S.tabLibrary()
        case .settings: return S.tabSettings()
        }
    }
}
