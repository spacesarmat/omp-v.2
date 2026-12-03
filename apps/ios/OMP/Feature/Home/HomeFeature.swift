import Foundation

/// Модуль главного экрана: регистрирует маршрут и передаёт ему данные.
struct HomeFeature: FeatureModule {
    let id = "home"
    let platforms: Set<AppPlatform> = [.phone, .tablet]
    let catalog: CatalogRepository

    func register(host: FeatureHost) {
        let rows = catalog.homeRows()
        host.route("home", start: true) {
            HomeView(rows: rows)
        }
    }
}
