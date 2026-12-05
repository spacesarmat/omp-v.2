import Foundation

/// Library screen module: registers the `library` route and hands the catalog to the view.
struct LibraryFeature: FeatureModule {
    let id = "library"
    let platforms: Set<AppPlatform> = [.phone, .tablet]
    let catalog: CatalogRepository

    func register(host: FeatureHost) {
        host.route("library") { navigator in
            LibraryView(catalog: catalog, navigator: navigator)
        }
    }
}
