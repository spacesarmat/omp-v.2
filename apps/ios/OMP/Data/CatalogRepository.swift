import Foundation

/// Catalog source. Demo for now, but the interface already separates UI from data:
/// swapping in a network source does not touch the screens.
///
/// Mirrors data/CatalogRepository.kt on Android: same methods, and `savedTitles()`
/// is mutable demo state (details toggles it, library renders it). The demo *set* of
/// titles is identical to Android; their display texts are localized per platform
/// (strings.xml vs. S in Design/Theme.swift) until the i18n task unifies them.
protocol CatalogRepository {
    func homeRows() -> [Row]
    func allTitles() -> [Title]
    func title(id: String) -> Title?
    func savedTitles() -> [Title]
    func search(query: String) -> [Title]
    func similar(id: String) -> [Title]
    func episodes(id: String) -> [Title]
    func toggleSaved(id: String) -> Bool
    func isSaved(id: String) -> Bool
}

/// Demo data — the same ids and metadata as in the Android app.
final class DemoCatalogRepository: CatalogRepository {
    private let titles: [Title] = [
        Title(id: "north-wind", name: "Северny wind", subtitle: "42 min · series 3", badge: "4K", year: "2024", genre: "Drama", rating: "8.1", description: "Atmospheric adventure, fits a single evening.", isSeries: true),
        Title(id: "quiet-ocean", name: "Quiet ocean", subtitle: "1 h 48 min", badge: "HD", year: "2023", genre: "Adventure", rating: "7.4", description: "Sea adventure, slow and calm."),
        Title(id: "city-lights", name: "City lights", subtitle: "35 min · series 7", year: "2021", genre: "Comedy", rating: "6.9", description: "Short city stories, light tone.", isSeries: true),
        Title(id: "night-shift", name: "Night shift", subtitle: "52 min · series 1", year: "2020", genre: "Thriller", rating: "5.8", description: "Night work story, tension in every part.", isSeries: true),
        Title(id: "red-line", name: "Red line", subtitle: "2024", badge: "TOP", year: "2024", genre: "Thriller", rating: "8.6", description: "Investigative story with a strong finale."),
        Title(id: "house-by-sea", name: "House by the sea", subtitle: "2023", year: "2023", genre: "Drama", rating: "7.7", description: "Family story near the sea."),
        Title(id: "fifth-element", name: "Fifth element", subtitle: "2022", year: "2022", genre: "Sci-fi", rating: "8.0", description: "Fantastic story with a question about the future."),
        Title(id: "seventh-sky", name: "Seventh sky", subtitle: "2021", year: "2021", genre: "Comedy", rating: "6.2", description: "Light story about everyday life."),
        Title(id: "omp-cinema", name: "OMP Cinema", subtitle: "Live", year: "2026", genre: "Live", description: "Live signal, nothing to play in the template."),
        Title(id: "omp-sport", name: "OMP Sport", subtitle: "Live", year: "2026", genre: "Live", description: "Live signal, nothing to play in the template."),
        Title(id: "omp-kids", name: "OMP Kids", subtitle: "Live", year: "2026", genre: "Live", description: "Live signal, nothing to play in the template."),
    ]

    // mutable demo state: the details screen toggles it, the library screen renders it.
    private var savedIds: [String] = [
        "quiet-ocean",
        "red-line",
        "house-by-sea",
        "fifth-element",
        "archived-city-lights",
        "north-wind",
    ]

    // copy of a title that left the catalog: kept in saved data only, so opening it
    // shows the error state of the details screen (same trick as on Android)
    private var archived: Title {
        guard let base = title(id: "city-lights") else {
            return Title(id: "archived-city-lights", name: "", subtitle: "")
        }
        return Title(
            id: "archived-city-lights",
            name: base.name,
            subtitle: base.subtitle,
            year: base.year,
            genre: base.genre,
            rating: base.rating,
            description: base.description,
            missingFromCatalog: true
        )
    }

    private func t(_ id: String) -> Title {
        guard let item = title(id: id) else { fatalError("demo catalog misses id \(id)") }
        return item
    }

    func allTitles() -> [Title] {
        // newest first (year descending): the New screen documents this order and it
        // mirrors Android's sortedByDescending { item.year ?: "0000" }.
        titles.sorted { a, b in (a.year ?? "0000") > (b.year ?? "0000") }
    }

    func title(id: String) -> Title? {
        titles.first { item in item.id == id }
    }

    func homeRows() -> [Row] {
        [
            Row(
                id: "continue",
                title: "Continue watching",
                items: [t("north-wind"), t("quiet-ocean"), t("city-lights"), t("night-shift")]
            ),
            Row(
                id: "popular",
                title: "Popular",
                items: [t("red-line"), t("house-by-sea"), t("fifth-element"), t("seventh-sky")]
            ),
            // live channels are out of the template (no streams): an empty tape drives
            // the error state of the home screen
            Row(id: "channels", title: "Channels", items: []),
        ]
    }

    func savedTitles() -> [Title] {
        let resolved = savedIds.compactMap { id in self.title(id: id) }
        if savedIds.contains(archived.id) { return resolved + [archived] }
        return resolved
    }

    func search(query: String) -> [Title] {
        let needle = query.trimmingCharacters(in: .whitespaces).lowercased()
        if needle.isEmpty { return titles }
        return titles.filter { item in
            item.name.lowercased().contains(needle)
                || item.subtitle.lowercased().contains(needle)
                || (item.genre ?? "").lowercased().contains(needle)
        }
    }

    func similar(id: String) -> [Title] {
        guard let base = title(id: id), base.genre != nil else { return [] }
        return Array(titles.filter { item in item.id != id && item.genre == base.genre }.prefix(6))
    }

    // the template has no episode metadata: episodes are derived from the series card
    // itself (a real API will return them) — same rule as on Android
    func episodes(id: String) -> [Title] {
        guard let base = title(id: id), base.isSeries else { return [] }
        return (1...3).map { index in
            Title(
                id: "\(base.id)-e\(index)",
                name: "\(base.name) \(index)",
                subtitle: base.subtitle,
                year: base.year,
                genre: base.genre,
                rating: base.rating,
                description: base.description
            )
        }
    }

    func toggleSaved(id: String) -> Bool {
        if let index = savedIds.firstIndex(of: id) {
            savedIds.remove(at: index)
            return false
        }
        savedIds.append(id)
        return true
    }

    func isSaved(id: String) -> Bool {
        savedIds.contains(id)
    }
}
