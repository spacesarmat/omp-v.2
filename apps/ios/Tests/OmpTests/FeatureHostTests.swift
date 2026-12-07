import SwiftUI
import XCTest

@testable import OMP

final class FeatureHostTests: XCTestCase {
    func testModulesRegisterRoutesForPlatform() {
        let host = FeatureHost()
        host.start(modules: [TestModule(id: "home", platforms: [.phone])], platform: .phone)

        XCTAssertEqual(host.routeCount, 1)
        XCTAssertNotNil(host.screen(for: "home"))
        XCTAssertEqual(host.defaultPath, "home")
    }

    func testModuleForAnotherPlatformIsSkipped() {
        let host = FeatureHost()
        host.start(modules: [TestModule(id: "ipad-only", platforms: [.tablet])], platform: .phone)

        XCTAssertEqual(host.routeCount, 0)
        XCTAssertNil(host.screen(for: "ipad-only"))
        XCTAssertNil(host.defaultPath)
    }

    func testDefaultPathIsFirstRegisteredRoute() {
        let host = FeatureHost()
        host.start(
            modules: [
                TestModule(id: "first", platforms: [.phone, .tablet]),
                TestModule(id: "second", platforms: [.phone, .tablet])
            ],
            platform: .tablet
        )

        XCTAssertEqual(host.routeCount, 2)
        XCTAssertEqual(host.defaultPath, "first")
    }

    func testScreenReceivesNavigatorWithRouteArgument() {
        let host = FeatureHost()
        host.start(modules: [TestModule(id: "details", platforms: [.phone])], platform: .phone)

        let navigator = Navigator()
        navigator.open(path: "details", arg: "north-wind")

        guard let factory = host.screen(for: navigator.currentPath) else {
            XCTFail("no screen for details")
            return
        }
        // the factory renders (AnyView), and the navigator carries the argument through
        XCTAssertNotNil(factory(navigator))
        XCTAssertEqual(navigator.currentArg, "north-wind")
    }
}

private struct TestModule: FeatureModule {
    let id: String
    let platforms: Set<AppPlatform>

    func register(host: FeatureHost) {
        host.route(id) { navigator in
            Text(navigator.currentPath)
        }
    }
}

final class NavigatorTests: XCTestCase {
    func testTabIsTheDefaultRoute() {
        let navigator = Navigator()
        XCTAssertEqual(navigator.currentPath, AppTab.home.path)
        XCTAssertNil(navigator.currentArg)
        XCTAssertFalse(navigator.canGoBack)
    }

    func testOpenPushesDetailsAboveTheTab() {
        let navigator = Navigator()
        navigator.open(path: "details", arg: "north-wind")

        XCTAssertEqual(navigator.currentPath, "details")
        XCTAssertEqual(navigator.currentArg, "north-wind")
        XCTAssertTrue(navigator.canGoBack)
    }

    func testBackPopsTheStackAndStopsAtTheTab() {
        let navigator = Navigator()
        navigator.open(path: "details", arg: "a")
        _ = navigator.back()

        XCTAssertFalse(navigator.back()) // empty stack: Android Back exits the app here
        XCTAssertEqual(navigator.currentPath, AppTab.home.path)
    }

    func testSelectTabDropsDetailsAndKeepsOrder() {
        let navigator = Navigator()
        navigator.open(path: "details", arg: "a")
        navigator.selectTab(.library)

        XCTAssertEqual(navigator.tab, .library)
        XCTAssertEqual(navigator.currentPath, AppTab.library.path)
        XCTAssertFalse(navigator.canGoBack)
    }

    func testTabsMatchTheTemplateRoutes() {
        XCTAssertEqual(AppTab.allCases.map { tab in tab.path }, ["home", "search", "new", "library", "settings"])
    }
}
