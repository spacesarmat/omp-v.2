package com.omp.tv.feature.home

import com.omp.tv.core.FeatureHost
import com.omp.tv.core.FeatureModule
import com.omp.tv.core.Platform
import com.omp.tv.data.CatalogRepository

/**
 * Модуль главного ТВ-экрана.
 *
 * Регистрирует себя стартовым маршрутом — на ТВ приложение всегда открывается
 * на домашнем экране, а дальше навигация идёт фокусом.
 */
class HomeFeature(private val catalog: CatalogRepository) : FeatureModule {

    override val id: String = "home"

    override val platforms: Set<Platform> = setOf(Platform.TV)

    override fun register(host: FeatureHost) {
        host.route("home", start = true) {
            TvHomeScreen(rows = catalog.homeRows())
        }
    }
}
