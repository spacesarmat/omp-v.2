package com.omp.tv.core

import androidx.compose.runtime.Composable

/** Целевые платформы Android-семейства. */
enum class Platform { PHONE, TV }

/**
 * Фича-модуль ТВ-приложения.
 *
 * Отличие от телефонной архитектуры: экран ТВ всегда фокус-ориентированный,
 * поэтому модуль регистрирует «ряды» и стартовый фокус, а не просто composable.
 */
interface FeatureModule {
    val id: String
    val platforms: Set<Platform>
    fun register(host: FeatureHost)
}

/**
 * Реестр ТВ-экранов и стартового фокуса.
 *
 * FeatureHost не знает, что внутри экрана; он лишь выдаёт composable и точку
 * входа для фокуса, чтобы Activity оставалась тонкой.
 */
class FeatureHost(private val platform: Platform = Platform.TV) {

    private val routes = LinkedHashMap<String, @Composable () -> Unit>()
    private var startPath: String? = null

    fun route(path: String, start: Boolean = false, screen: @Composable () -> Unit): FeatureHost {
        routes[path] = screen
        if (start || startPath == null) startPath = path
        return this
    }

    fun start(modules: List<FeatureModule>): FeatureHost {
        modules
            .filter { module -> platform in module.platforms }
            .forEach { module -> module.register(this) }
        return this
    }

    fun screen(path: String): (@Composable () -> Unit)? = routes[path]

    fun defaultPath(): String? = startPath ?: routes.keys.firstOrNull()
}
