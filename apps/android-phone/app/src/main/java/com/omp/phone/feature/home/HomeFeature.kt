package com.omp.phone.feature.home

import com.omp.phone.core.FeatureHost
import com.omp.phone.core.FeatureModule
import com.omp.phone.core.Platform
import com.omp.phone.data.CatalogRepository

/**
 * Модуль главного экрана: регистрирует маршрут и передаёт ему данные.
 * Всё, что относится к главному экрану, лежит в этом пакете.
 */
class HomeFeature(private val catalog: CatalogRepository) : FeatureModule {

    override val id: String = "home"

    override val platforms: Set<Platform> = setOf(Platform.PHONE, Platform.TV)

    override fun register(host: FeatureHost) {
        host.route("home") { navigator ->
            HomeScreen(rows = catalog.homeRows(), navigator = navigator)
        }
    }
}
