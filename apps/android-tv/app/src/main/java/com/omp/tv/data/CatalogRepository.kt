package com.omp.tv.data

/**
 * Источник данных ТВ-каталога.
 *
 * На ТВ особенно важен кэш: сеть медленная, а листать ряды нужно мгновенно.
 * Поэтому интерфейс отделён от реализации — кэширующий слой появится здесь.
 */
interface CatalogRepository {
    fun homeRows(): List<Row>
}

/** Демонстрационные данные, пока нет backend. */
class DemoCatalogRepository : CatalogRepository {

    // TODO: section titles below are demo data, not localized UI strings yet.
    // English defaults keep the TV home readable under an English system
    // locale; full localization (res/values-ru, packages/i18n) is planned in
    // docs/tasks/i18n.md.
    override fun homeRows(): List<Row> = listOf(
        Row(
            title = "Recommended today",
            items = listOf(
                Title("polar-night", "Полярная ночь", "Детектив · 8 серий", "NEW"),
                Title("wind-of-change", "Ветер перемен", "Драма · 2024"),
                Title("city-code", "Код города", "Триллер · 2023"),
                Title("sea-knot", "Морской узел", "Приключения · 2022"),
            ),
        ),
        Row(
            title = "Movies",
            items = listOf(
                Title("north-road", "Дорога на север", "2024"),
                Title("warm-rain", "Тёплый дождь", "2023"),
                Title("glass-house", "Стеклянный дом", "2022"),
                Title("last-session", "Последний сеанс", "2021"),
                Title("quiet-surf", "Тихий прибой", "2020"),
            ),
        ),
        Row(
            title = "TV Shows",
            items = listOf(
                Title("fifth-floor", "Пятый этаж", "2 сезона"),
                Title("comm-line", "Линия связи", "1 сезон"),
                Title("white-noise", "Белый шум", "3 сезона"),
            ),
        ),
    )
}
