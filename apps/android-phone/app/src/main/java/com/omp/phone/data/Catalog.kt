package com.omp.phone.data

/** Карточка контента. */
data class Title(
    val id: String,
    val name: String,
    val subtitle: String,
    val badge: String? = null,
)

/** Группа карточек на главном экране. */
data class Row(
    val title: String,
    val items: List<Title>,
)
