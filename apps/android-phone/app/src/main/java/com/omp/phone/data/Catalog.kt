package com.omp.phone.data

data class Title(
    val id: String,
    val name: String,
    val subtitle: String,
    val badge: String? = null,
    val year: String? = null,
    val genre: String? = null,
    val rating: String? = null,
    val description: String = "",
    val isSeries: Boolean = false,
)

data class Row(
    val id: String,
    val title: String,
    val items: List<Title>,
)
