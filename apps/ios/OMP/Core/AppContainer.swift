import UIKit

/// Ручной DI-контейнер: зависимости собираются в одном месте.
///
/// Пока данные демонстрационные; при появлении API меняется только строка
/// создания репозитория.
final class AppContainer {
    let catalog: CatalogRepository
    let moduleHost: FeatureHost

    init() {
        let catalog = DemoCatalogRepository()
        self.catalog = catalog

        let platform: AppPlatform = UIDevice.current.userInterfaceIdiom == .pad ? .tablet : .phone
        let host = FeatureHost()
        host.start(modules: [HomeFeature(catalog: catalog)], platform: platform)
        self.moduleHost = host
    }
}
