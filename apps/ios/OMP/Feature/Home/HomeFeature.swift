import Foundation

/// Home screen module: registers the route and hands it the data.
struct HomeFeature: FeatureModule {
    let id = "home"
    let platforms: Set<AppPlatform> = [.phone, .tablet]
    let catalog: CatalogRepository

    func register(host: FeatureHost) {
        host.route("home", start: true) { navigator in
            HomeView(rows: catalog.homeRows(), navigator: navigator)
        }
    }
}
