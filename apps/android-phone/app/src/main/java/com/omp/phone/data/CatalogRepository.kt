package com.omp.phone.data

/**
 * Источник данных каталога. Пока реализация демонстрационная, но интерфейс
 * уже отделяет UI от данных: замена на сетевой источник не затронет экраны.
 */
interface CatalogRepository {
    fun homeRows(): List<Row>
}

/** Демонстрационные данные, пока нет backend. */
class DemoCatalogRepository : CatalogRepository {

    override fun homeRows(): List<Row> = listOf(
        Row(
            title = "Продолжить просмотр",
            items = listOf(
                Title("north-wind", "Северный ветер", "42 мин · серия 3", "4K"),
                Title("quiet-ocean", "Тихий океан", "1 ч 48 мин", "HD"),
                Title("city-lights", "Городские огни", "35 мин · серия 7"),
                Title("night-shift", "Ночная смена", "52 мин · серия 1"),
            ),
        ),
        Row(
            title = "Популярное",
            items = listOf(
                Title("red-line", "Красная линия", "2024", "ТОП"),
                Title("house-by-sea", "Дом у моря", "2023"),
                Title("fifth-element", "Пятый элемент", "2022"),
                Title("seventh-sky", "Седьмое небо", "2021"),
            ),
        ),
        Row(
            title = "Телеканалы",
            items = listOf(
                Title("omp-cinema", "OMP Кино", "Прямой эфир"),
                Title("omp-sport", "OMP Спорт", "Прямой эфир"),
                Title("omp-kids", "OMP Дети", "Прямой эфир"),
            ),
        ),
    )
}
