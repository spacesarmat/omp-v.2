import SwiftUI

/// Root view: the shell of the template.
///
/// Like MainActivity on Android, this file does not know which screens exist:
/// modules register routes in FeatureHost, and AppShell resolves one route against
/// the Navigator (tabs + details stack). The navigator lives here as app state
/// (`@StateObject`), so switching a tab or pushing details re-renders the shell.
struct RootView: View {
    @StateObject private var navigator = Navigator()
    private let host: FeatureHost

    init(container: AppContainer) {
        self.host = container.moduleHost
    }

    var body: some View {
        ZStack {
            OmpTheme.background.ignoresSafeArea()

            AppShell(navigator: navigator, host: host)
        }
        .preferredColorScheme(.dark)
    }
}
