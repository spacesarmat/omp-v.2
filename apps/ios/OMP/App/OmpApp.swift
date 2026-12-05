import SwiftUI

/// Portrait-only: the template runs in portrait on both phones and tablets.
/// The restriction is declarative: `OMP/Resources/Info.plist` sets
/// `UIRequiresFullScreen` plus `UISupportedInterfaceOrientations` (and the
/// `~ipad` variant). The Swift entry point configures no window itself:
/// no size, aspect ratio or `windowConfiguration` is pinned here.
@main
struct OmpApp: App {
    private let container = AppContainer()

    var body: some Scene {
        WindowGroup {
            RootView(container: container)
        }
    }
}
