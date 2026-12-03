package com.omp.tv.data

/** Карточка контента на ТВ. */
data class Title(
    val id: String,
    val name: String,
    val subtitle: String,
    val badge: String? = null,
)

/** Ряд контента (горизонтальная лента). */
data class Row(
    val title: String,
    val items: List<Title>,
)
