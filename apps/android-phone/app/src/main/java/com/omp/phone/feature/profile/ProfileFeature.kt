package com.omp.phone.feature.profile

import com.omp.phone.core.FeatureHost
import com.omp.phone.core.FeatureModule
import com.omp.phone.core.Platform

/**
 * Module of the profile screen. The template has no account data, so the module
 * takes no dependencies: it only registers the `profile` route.
 */
class ProfileFeature : FeatureModule {

    override val id: String = "profile"

    override val platforms: Set<Platform> = setOf(Platform.PHONE)

    override fun register(host: FeatureHost) {
        host.route("profile") { navigator ->
            ProfileScreen(navigator = navigator)
        }
    }
}
