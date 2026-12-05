package com.omp.tv

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import com.omp.tv.core.FeatureHost
import com.omp.tv.design.OmpTheme
import com.omp.tv.feature.home.HomeFeature

/**
 * Единственная Activity ТВ-приложения.
 *
 * На ТВ Back — частая кнопка, поэтому обработка вынесена явно: пока экран
 * один, Back завершает приложение; при появлении навигации здесь будет
 * «вернуться на уровень выше».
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

                BackHandler {
                    finish()
                }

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
