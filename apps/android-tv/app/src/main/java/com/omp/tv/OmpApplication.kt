package com.omp.tv

import android.app.Application
import com.omp.tv.core.AppContainer

/**
 * Точка входа ТВ-приложения.
 *
 * На ТВ процесс живёт долго и часто переиспользуется между запусками,
 * поэтому контейнер зависимостей создаётся один раз в Application.
 */
class OmpApplication : Application() {

    lateinit var container: AppContainer
        private set

    override fun onCreate() {
        super.onCreate()
        container = AppContainer(applicationContext)
    }
}
