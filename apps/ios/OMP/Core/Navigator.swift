import Foundation
import Combine

/// Tabs of the mobile template and the route stack above them.
///
/// Own implementation (NavigationStack is iOS 16, the project supports iOS 15):
/// the tab plus a stack of details routes is the whole navigation state, mirrored
/// one-to-one by Navigator in the Android app.

enum AppTab: String, CaseIterable {
    case home
    case search
    case newTab
    case library
    case settings

    var path: String {
        switch self {
        case .newTab: return "new"
        default: return rawValue
        }
    }
}

/// Route in the overlay stack: path + optional argument (details gets the title id).
struct AppRoute: Equatable {
    let path: String
    let arg: String?
}

final class Navigator: ObservableObject {
    @Published var tab: AppTab = .home
    @Published private(set) var stack: [AppRoute] = []

    /// From the bottom bar: choose a root screen and drop any details above it.
    func selectTab(_ next: AppTab) {
        tab = next
        stack = []
    }

    /// From a card: push details above the current tab.
    func open(path: String, arg: String? = nil) {
        stack.append(AppRoute(path: path, arg: arg))
    }

    /// Pop the top route. False when only a tab remains (Android Back exits there).
    @discardableResult
    func back() -> Bool {
        guard !stack.isEmpty else { return false }
        stack.removeLast()
        return true
    }

    var canGoBack: Bool { !stack.isEmpty }

    var currentPath: String { stack.last?.path ?? tab.path }

    var currentArg: String? { stack.last?.arg }
}
