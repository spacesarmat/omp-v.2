import SwiftUI

/// Module of the "new" screen (tab `new`): registers the route and hands the catalog
/// to the view, which lists titles newest-first (year descending — honest demo
/// ordering until a real release-date source appears). Mirrors feature/new/ on Android.
struct NewFeature: FeatureModule {
    let id = "new"
    let platforms: Set<AppPlatform> = [.phone, .tablet]
    let catalog: CatalogRepository

    init(catalog: CatalogRepository) { self.catalog = catalog }

    func register(host: FeatureHost) {
        host.route("new") { navigator in
            NewView(catalog: catalog, navigator: navigator)
        }
    }
}
