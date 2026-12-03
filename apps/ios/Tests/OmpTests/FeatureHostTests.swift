import SwiftUI
import XCTest

@testable import OMP

final class FeatureHostTests: XCTestCase {
    func testModulesRegisterRoutesForPlatform() {
        let host = FeatureHost()
        host.start(modules: [TestModule(id: "home", platforms: [.phone])], platform: .phone)

        XCTAssertEqual(host.routeCount, 1)
        XCTAssertNotNil(host.startScreen())
    }

    func testModuleForAnotherPlatformIsSkipped() {
        let host = FeatureHost()
        host.start(modules: [TestModule(id: "ipad-only", platforms: [.tablet])], platform: .phone)

        XCTAssertEqual(host.routeCount, 0)
        XCTAssertNil(host.startScreen())
    }

    func testStartPathIsFirstRegisteredRoute() {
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
}

private struct TestModule: FeatureModule {
    let id: String
    let platforms: Set<AppPlatform>

    func register(host: FeatureHost) {
        host.route(id) {
            Text(id)
        }
    }
}
