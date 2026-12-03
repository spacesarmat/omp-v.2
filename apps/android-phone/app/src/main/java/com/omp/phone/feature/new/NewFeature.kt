package com.omp.phone.feature.new

import com.omp.phone.core.FeatureHost
import com.omp.phone.core.FeatureModule
import com.omp.phone.core.Platform
import com.omp.phone.data.CatalogRepository

/**
 * Module of the "new" screen: registers the `new` route and hands the catalog
 * to the screen, which sorts titles newest-first (the template has no real
 * release dates — year is the ordering key until a data source appears).
 */
class NewFeature(private val catalog: CatalogRepository) : FeatureModule {

    override val id: String = "new"

    override val platforms: Set<Platform> = setOf(Platform.PHONE)

    override fun register(host: FeatureHost) {
        host.route("new") { navigator ->
            NewScreen(catalog = catalog, navigator = navigator)
        }
    }
}
