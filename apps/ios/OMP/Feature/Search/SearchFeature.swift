import Foundation

/// Search screen module: registers the `search` route and hands the catalog to the view.
struct SearchFeature: FeatureModule {
    let id = "search"
    let platforms: Set<AppPlatform> = [.phone, .tablet]
    let catalog: CatalogRepository

    func register(host: FeatureHost) {
        host.route("search") { navigator in
            SearchView(catalog: catalog, navigator: navigator)
        }
    }
}
