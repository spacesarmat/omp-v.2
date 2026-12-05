package com.omp.phone.core

import androidx.compose.runtime.Composable

/** Целевые платформы Android-семейства. */
enum class Platform { PHONE, TV }

/**
 * Фича-модуль — единица функциональности приложения.
 *
 * Правило проекта: каждый модуль живёт в отдельном пакете feature/<name>/
 * и содержит свой экран, состояние и работу с данными. Новый модуль не
 * правит чужие файлы: он регистрирует маршруты через FeatureHost.
 */
interface FeatureModule {
    val id: String
    val platforms: Set<Platform>
    fun register(host: FeatureHost)
}

/**
 * Реестр экранов. Activity не знает про конкретные экраны — только про host.
 * Это позволяет добавлять модули, не меняя MainActivity.
 */
class FeatureHost(private val platform: Platform = Platform.PHONE) {

    private val routes = LinkedHashMap<String, @Composable (Navigator) -> Unit>()

    /**
     * Registers a screen under `path`. The screen receives the navigator, so it can
     * read the current route argument (details id) and trigger navigation.
     */
    fun route(path: String, screen: @Composable (Navigator) -> Unit): FeatureHost {
        routes[path] = screen
        return this
    }

    /** Регистрирует модули, подходящие под платформу. */
    fun start(modules: List<FeatureModule>): FeatureHost {
        modules
            .filter { module -> platform in module.platforms }
            .forEach { module -> module.register(this) }
        return this
    }

    /**
     * returns the screen registered under `path` (AppShell resolves it against
     * Navigator.currentPath). Null when no module registered such a route.
     */
    fun screen(path: String): (@Composable (Navigator) -> Unit)? = routes[path]

    fun defaultPath(): String? = routes.keys.firstOrNull()
}
