package com.omp.phone.feature.details

import com.omp.phone.core.FeatureHost
import com.omp.phone.core.FeatureModule
import com.omp.phone.core.Navigator
import com.omp.phone.core.Platform
import com.omp.phone.data.CatalogRepository

/**
 * Module of the details screen: the route above the tabs, opened from a card with
 * `navigator.open("details", id)`; the screen reads the id through
 * Navigator.currentArg.
 */
class DetailsFeature(private val catalog: CatalogRepository) : FeatureModule {

    override val id: String = "details"

    override val platforms: Set<Platform> = setOf(Platform.PHONE)

    override fun register(host: FeatureHost) {
        host.route("details") { navigator ->
            DetailsScreen(catalog = catalog, navigator = navigator)
        }
    }
}
