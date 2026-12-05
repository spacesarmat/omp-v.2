import Foundation

/// Profile screen module. The template has no account data, so the module takes
/// no dependencies: it only registers the `profile` route (mirrors ProfileFeature.kt).
struct ProfileFeature: FeatureModule {
    let id = "profile"
    let platforms: Set<AppPlatform> = [.phone, .tablet]

    func register(host: FeatureHost) {
        host.route("profile") { navigator in
            ProfileView(navigator: navigator)
        }
host.route("settings") { navigator in
            ProfileView(navigator: navigator)
        }
    }
}
