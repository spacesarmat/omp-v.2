package com.omp.phone

import android.app.Application
import com.omp.phone.core.AppContainer

/**
 * Точка входа приложения. Собирает зависимости один раз и отдаёт их экранам.
 */
class OmpApplication : Application() {

    lateinit var container: AppContainer
        private set

    override fun onCreate() {
        super.onCreate()
        container = AppContainer(applicationContext)
    }
}
