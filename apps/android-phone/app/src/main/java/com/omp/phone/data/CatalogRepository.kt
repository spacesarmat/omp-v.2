package com.omp.phone.data

/**
 * Catalog of the template. `savedTitles()` is demo state: the library screen reads it,
 * while `toggleSaved(id)` / `isSaved(id)` (used by the details screen) write and read it,
 * so saving stays inside the MVP without a network layer.
 */interface CatalogRepository {
    fun homeRows(): List<Row>
    fun allTitles(): List<Title>
    fun title(id: String): Title?
    fun savedTitles(): List<Title>
    fun search(query: String): List<Title>
    fun similar(id: String): List<Title>
    fun episodes(id: String): List<Title>
    fun toggleSaved(id: String): Boolean
    fun isSaved(id: String): Boolean
}

/** demo data, same set as DemoCatalogRepository in the iOS app */
class DemoCatalogRepository : CatalogRepository {

    private val titles: List<Title> = listOf(
        Title("north-wind", "Северный ветер", "42 мин · серия 3", "4K", "2024", "Drama", "8.1", "Atmospheric adventure, fits a single evening.", true),
        Title("quiet-ocean", "Тихий океан", "1 ч 48 мин", "HD", "2023", "Adventure", "7.4", "Sea adventure, slow and calm.", false),
        Title("city-lights", "Городские огни", "35 мин · серия 7", null, "2021", "Comedy", "6.9", "Short city stories, light tone.", true),
        Title("night-shift", "Ночная смена", "52 мин · серия 1", null, "2020", "Thriller", "5.8", "Night work story, tension in every part.", true),
        Title("red-line", "Красная линия", "2024", "ТОП", "2024", "Thriller", "8.6", "Investigative story with a strong finale.", false),
        Title("house-by-sea", "Дом у моря", "2023", null, "2023", "Drama", "7.7", "Family story near the sea.", false),
        Title("fifth-element", "Пятый элемент", "2022", null, "2022", "Sci-fi", "8.0", "Fantastic story with a question about the future.", false),
        Title("seventh-sky", "Седьмое небо", "2021", null, "2021", "Comedy", "6.2", "Light story about everyday life.", false),
        Title("omp-cinema", "OMP Кино", "Прямой эфир", null, "2026", "Live", null, "Live signal, nothing to play in the template.", false),
        Title("omp-sport", "OMP Спорт", "Прямой эфир", null, "2026", "Live", null, "Live signal, nothing to play in the template.", false),
        Title("omp-kids", "OMP Дети", "Прямой эфир", null, "2026", "Live", null, "Live signal, nothing to play in the template.", false),
    )

    // mutable demo state: the details screen toggles it, the library screen renders it.
    // java.util.LinkedHashSet keeps the saved order deterministic (Kotlin stdlib
    // `set` is not used here because it collides with data class Row in this package).
    private val savedIds: LinkedHashSet<String> = LinkedHashSet(
        listOf(
            "quiet-ocean",
            "red-line",
            "house-by-sea",
            "fifth-element",
            "archived-city-lights",
            "north-wind",
        ),
    )

    private fun t(id: String): Title = titles.first { item -> item.id == id }

    // copy of a title that left the catalog: kept in saved data only,
    // so opening it shows the error state of the details screen
    private val archived: Title by lazy {
        val base = title("city-lights")
        Title(
            id = "archived-city-lights",
            name = base?.name ?: "",
            subtitle = base?.subtitle ?: "",
            badge = null,
            year = base?.year,
            genre = base?.genre,
            rating = base?.rating,
            description = base?.description ?: "",
        )
    }

    override fun title(id: String): Title? = titles.firstOrNull { item -> item.id == id }

    // newest-first list for the `new` tab; year is the ordering key until a real
    // release-date source appears (titles without year sort last)
    override fun allTitles(): List<Title> =
        titles.sorted { a, b -> (b.year ?: "0000").compareTo(a.year ?: "0000") }

    override fun homeRows(): List<Row> = listOf(
        Row("continue", "Продолжить просмотр", listOf(t("north-wind"), t("quiet-ocean"), t("city-lights"), t("night-shift"))),
        Row("popular", "Популярное", listOf(t("red-line"), t("house-by-sea"), t("fifth-element"), t("seventh-sky"))),
        // live channels are out of the template (no streams): an empty tape
        // drives the error state of the home screen
        Row("channels", "Телеканалы", emptyList()),
    )

    override fun savedTitles(): List<Title> =
        savedIds.toList().map { id -> title(id) }.filterNotNull() + archivedList()

    // the archived copy only shows up while its id stays in the saved set
    private fun archivedList(): List<Title> =
        if (savedIds.contains(archived.id)) listOf(archived) else emptyList()

    override fun toggleSaved(id: String): Boolean {
        if (savedIds.contains(id)) {
            savedIds.remove(id)
            return false
        }
        savedIds.add(id)
        return true
    }

    override fun isSaved(id: String): Boolean = savedIds.contains(id)

    override fun search(query: String): List<Title> {
        val needle = query.trim().toLowerCase()
        if (needle.isEmpty()) return titles
        return titles.filter { item ->
            item.name.toLowerCase().contains(needle) ||
                item.subtitle.toLowerCase().contains(needle) ||
                (item.genre ?: "").toLowerCase().contains(needle)
        }
    }

    override fun similar(id: String): List<Title> {
        val base = title(id) ?: return emptyList()
        if (base.genre == null) return emptyList()
        return titles.filter { item -> item.id != id && item.genre == base.genre }.take(6)
    }

    // the template has no episode metadata: episodes are derived from the
    // series card itself (real API will return them)
    override fun episodes(id: String): List<Title> {
        val base = title(id) ?: return emptyList()
        if (!base.isSeries) return emptyList()
        return (1..3).map { index ->
            base.copy(
                id = "${base.id}-e${index}",
                name = "${base.name} ${index}",
                subtitle = base.subtitle,
                badge = null,
                isSeries = false,
            )
        }
    }
}
