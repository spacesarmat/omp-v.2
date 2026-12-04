package com.omp.phone

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import com.omp.design.mobile.OmpTokens
import com.omp.phone.core.Navigator
import com.omp.phone.design.OmpTheme
import com.omp.phone.ui.AppShell
import com.omp.phone.ui.components.OmpLogoMark
import com.omp.phone.feature.details.DetailsFeature
import com.omp.phone.feature.home.HomeFeature
import com.omp.phone.feature.new.NewFeature
import com.omp.phone.feature.profile.ProfileFeature
import com.omp.phone.feature.library.LibraryFeature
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
                NewFeature(container.catalog),
                ProfileFeature(),
                DetailsFeature(container.catalog),
                LibraryFeature(container.catalog),
            ),
        )

        setContent {
            OmpTheme {
                val navigator = remember { Navigator() }

                // Startup splash: the OMP mark (drawn from tokens — no SVG dependency)
                // covers the shell until the first frame is painted, then removes itself.
                val booted = remember { mutableStateOf(false) }
                Box(modifier = Modifier.fillMaxSize()) {
                    AppShell(navigator = navigator, host = host)
                    if (!booted.value) {
                        Surface(modifier = Modifier.fillMaxSize(), color = OmpTokens.OmpColor.bg) {
                            Box(modifier = Modifier.fillMaxSize()) {
                                OmpLogoMark(side = (72f * OmpTokens.OmpLayout.tabletScale).px)
                            }
                        }
                    }
                }

                // one frame after the first paint, drop the splash
                booted.value = true
            }
        }
    }
}
