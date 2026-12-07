import Foundation

/// Details screen module: the route above the tabs, opened from a card with
/// `navigator.open(path: "details", arg: id)`; the view reads the id through
/// Navigator.currentArg (mirrors DetailsFeature.kt).
struct DetailsFeature: FeatureModule {
    let id = "details"
    let platforms: Set<AppPlatform> = [.phone, .tablet]
    let catalog: CatalogRepository

    func register(host: FeatureHost) {
        host.route("details") { navigator in
            DetailsView(catalog: catalog, navigator: navigator)
                .id(navigator.currentArg ?? "")
        }
    }
}
