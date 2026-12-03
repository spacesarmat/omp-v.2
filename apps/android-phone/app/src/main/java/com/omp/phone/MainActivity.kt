package com.omp.phone

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import com.omp.phone.core.FeatureHost
import com.omp.phone.design.OmpTheme
import com.omp.phone.feature.home.HomeFeature

/**
 * Единственная Activity приложения.
 *
 * Она не знает, какие экраны существуют: список модулей собирается здесь,
 * а маршруты регистрирует FeatureHost. Новый модуль = новая строка в списке.
 */
class MainActivity : ComponentActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val container = (application as OmpApplication).container
        val host = container.moduleHost.start(
            listOf(
                HomeFeature(container.catalog),
            ),
        )

        setContent {
            OmpTheme {
                val path = remember { host.defaultPath() ?: "home" }
                val screen: (@Composable () -> Unit)? = host.screen(path)

                Surface(
                    modifier = Modifier.fillMaxSize(),
                    color = MaterialTheme.colorScheme.background,
                ) {
                    screen?.invoke()
                }
            }
        }
    }
}
