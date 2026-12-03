package com.omp.phone.feature.library

import com.omp.phone.core.FeatureHost
import com.omp.phone.core.FeatureModule
import com.omp.phone.core.Platform
import com.omp.phone.data.CatalogRepository

/**
 * Module of the saved-titles screen: registers the `library` route and hands
 * the catalog to the screen (the template has no persistence layer).
 */
class LibraryFeature(private val catalog: CatalogRepository) : FeatureModule {

    override val id: String = "library"

    override val platforms: Set<Platform> = setOf(Platform.PHONE)

    override fun register(host: FeatureHost) {
        host.route("library") { navigator ->
            LibraryScreen(catalog = catalog, navigator = navigator)
        }
    }
}
