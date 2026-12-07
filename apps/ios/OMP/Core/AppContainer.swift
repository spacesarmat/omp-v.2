import UIKit

/// Manual DI container: all dependencies are assembled in one place.
///
/// Data is still demo; when a real API appears, only the repository creation line
/// changes and modules keep working against the CatalogRepository interface.
final class AppContainer {
    let catalog: CatalogRepository
    let moduleHost: FeatureHost

    init() {
        let catalog = DemoCatalogRepository()
        self.catalog = catalog

        let platform: AppPlatform = UIDevice.current.userInterfaceIdiom == .pad ? .tablet : .phone
        let host = FeatureHost()
        host.start(
            modules: [
                HomeFeature(catalog: catalog),
                SearchFeature(catalog: catalog),
                NewFeature(catalog: catalog),
                ProfileFeature(),
                DetailsFeature(catalog: catalog),
                LibraryFeature(catalog: catalog),
            ],
            platform: platform
        )
        self.moduleHost = host
    }
}
