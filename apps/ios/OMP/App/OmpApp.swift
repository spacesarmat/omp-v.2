import SwiftUI

/// Portrait-only: the template runs in portrait on both phones and tablets.
/// Full-screen apps are locked by Info.plist `UIRequiresFullScreen` +
/// `UISupportedInterfaceOrientations`; a windowed app (iPad) additionally pins
/// its window to a fixed portrait size via `windowConfiguration`.
@main
struct OmpApp: App {
    private let container = AppContainer()

    var body: some Scene {
        WindowGroup {
            RootView(container: container)
        }
        .windowConfiguration(
            aspectRatio: 9.0 / 16.0,
            size: CGSize(width: 480, height: 854),
            position: .center
        )
    }
}
