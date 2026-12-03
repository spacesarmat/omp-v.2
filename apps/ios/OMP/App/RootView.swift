import SwiftUI

/// Root view: the shell of the template.
///
/// Like MainActivity on Android, this file does not know which screens exist:
/// modules register routes in FeatureHost, and AppShell resolves one route against
/// the Navigator (tabs + details stack). The navigator lives here as app state
/// (`@StateObject`), so switching a tab or pushing details re-renders the shell.
struct RootView: View {
    @StateObject private var navigator = Navigator()
    // Startup splash: false until the first painted frame (mirrors MainActivity.kt).
    @State private var booted = false
    private let host: FeatureHost

    init(container: AppContainer) {
        self.host = container.moduleHost
    }

    var body: some View {
        ZStack {
            OmpTheme.background.ignoresSafeArea()

            AppShell(navigator: navigator, host: host)

            // Startup splash: the OMP mark (drawn from tokens — see OmpLogoMark)
            // covers the shell until the first frame is painted, then disappears.
            if !booted {
                ZStack {
                    OmpTheme.background
                    OmpLogoMark(side: 72)
                }
            }
        }
        .preferredColorScheme(.dark)
        // Drop the splash after the first paint; SwiftUI's own launch screen
        // (UILaunchScreen in Info.plist) covers everything before this view exists.
        .task {
            booted = true
        }
    }
}
