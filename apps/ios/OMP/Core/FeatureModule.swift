import SwiftUI

/// Платформа внутри мобильного семейства.
///
/// Дизайн общий для iPhone и iPad (и совпадает с Android-телефоном/планшетом),
/// поэтому различается только плотность интерфейса, а не состав экранов.
enum AppPlatform: String {
    case phone
    case tablet

    var isTablet: Bool {
        self == .tablet
    }
}

/// Фича-модуль приложения.
///
/// Правило проекта (общее с Android): каждый модуль — отдельная папка
/// Feature/<Name>/ со своим экраном и данными; модуль регистрирует маршрут
/// в FeatureHost и не правит чужие файлы.
protocol FeatureModule {
    var id: String { get }
    var platforms: Set<AppPlatform> { get }
    func register(host: FeatureHost)
}

/// Реестр экранов и стартового маршрута.
final class FeatureHost {
    private var routes: [String: () -> AnyView] = [:]
    private var startPath: String?

    /// Регистрирует экран. `start: true` делает его стартовым.
    func route<V: View>(_ path: String, start: Bool = false, @ViewBuilder screen: @escaping () -> V) {
        routes[path] = { AnyView(screen()) }
        if start || startPath == nil {
            startPath = path
        }
    }

    /// Регистрирует модули, подходящие под платформу.
    @discardableResult
    func start(modules: [FeatureModule], platform: AppPlatform) -> FeatureHost {
        for module in modules where module.platforms.contains(platform) {
            module.register(host: self)
        }
        return self
    }

    /// Стартовый экран (nil, если модули не зарегистрировали маршрутов).
    func startScreen() -> AnyView? {
        guard let path = startPath, let factory = routes[path] else {
            return nil
        }
        return factory()
    }

    var defaultPath: String? {
        startPath ?? routes.keys.first
    }

    var routeCount: Int {
        routes.count
    }
}
