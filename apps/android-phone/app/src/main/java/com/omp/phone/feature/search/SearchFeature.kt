package com.omp.phone.feature.search

import com.omp.phone.core.FeatureHost
import com.omp.phone.core.FeatureModule
import com.omp.phone.core.Navigator
import com.omp.phone.core.Platform
import com.omp.phone.data.CatalogRepository

class SearchFeature(private val catalog: CatalogRepository) : FeatureModule {

    override val id: String = "search"

    override val platforms: Set<Platform> = setOf(Platform.PHONE)

    override fun register(host: FeatureHost) {
        host.route("search") { navigator ->
            SearchScreen(catalog = catalog, navigator = navigator)
        }
    }
}
