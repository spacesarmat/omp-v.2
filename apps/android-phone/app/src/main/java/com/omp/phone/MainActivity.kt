package com.omp.phone

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.remember
import com.omp.phone.core.Navigator
import com.omp.phone.design.OmpTheme
import com.omp.phone.ui.AppShell
import com.omp.phone.feature.details.DetailsFeature
import com.omp.phone.feature.home.HomeFeature
import com.omp.phone.feature.library.LibraryFeature
import com.omp.phone.feature.profile.ProfileFeature
import com.omp.phone.feature.search.SearchFeature

/**
 * the only Activity in the application.
 *
 * It does not know which screens exist: the list of modules is assembled here,
 * and FeatureHost registers the routes. A new module = a new line in the list.
 * The only thing the Activity renders is the shell, which resolves screens
 * against the navigator (tabs + details stack).
 */
class MainActivity : ComponentActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val container = (application as OmpApplication).container
        val host = container.moduleHost.start(
            listOf(
                HomeFeature(container.catalog),
                SearchFeature(container.catalog),
                LibraryFeature(container.catalog),
                ProfileFeature(),
                DetailsFeature(container.catalog),
            ),
        )

        setContent {
            OmpTheme {
                val navigator = remember { Navigator() }
                AppShell(navigator = navigator, host = host)
            }
        }
    }
}
