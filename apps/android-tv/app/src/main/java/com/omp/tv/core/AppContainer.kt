package com.omp.tv.core

import android.content.Context
import com.omp.tv.data.CatalogRepository
import com.omp.tv.data.DemoCatalogRepository

/**
 * Ручной DI-контейнер ТВ-приложения.
 *
 * На ТВ важно, чтобы создание зависимостей было дешёвым: контейнер живёт
 * в Application и переживает пересоздание Activity.
 */
class AppContainer(context: Context) {

    @Suppress("unused")
    private val appContext: Context = context.applicationContext

    val catalog: CatalogRepository = DemoCatalogRepository()
    val moduleHost: FeatureHost = FeatureHost(Platform.TV)
}
