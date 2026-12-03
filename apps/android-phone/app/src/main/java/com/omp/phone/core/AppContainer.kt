package com.omp.phone.core

import android.content.Context
import com.omp.phone.data.CatalogRepository
import com.omp.phone.data.DemoCatalogRepository

/**
 * Ручной DI-контейнер: все зависимости собираются в одном месте.
 *
 * Когда появятся реальные источники данных (API, БД), здесь меняется одна
 * строка, а модули продолжают работать с интерфейсом CatalogRepository.
 */
class AppContainer(context: Context) {

    @Suppress("unused")
    private val appContext: Context = context.applicationContext

    val catalog: CatalogRepository = DemoCatalogRepository()
    val moduleHost: FeatureHost = FeatureHost(Platform.PHONE)
}
