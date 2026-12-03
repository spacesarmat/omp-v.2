import Foundation

/// Источник данных каталога. Пока демонстрационный, но интерфейс уже отделяет
/// UI от данных: замена на сетевой источник не затронет экраны.
protocol CatalogRepository {
    func homeRows() -> [Row]
}

/// Демонстрационные данные, пока нет backend.
///
/// Набор тот же, что в Android-приложении: общий мобильный шаблон дизайна
/// должен выглядеть одинаково на обеих платформах.
struct DemoCatalogRepository: CatalogRepository {
    func homeRows() -> [Row] {
        [
            Row(
                id: "continue",
                title: "Продолжить просмотр",
                items: [
                    Title(id: "north-wind", name: "Северный ветер", subtitle: "42 мин · серия 3", badge: "4K"),
                    Title(id: "quiet-ocean", name: "Тихий океан", subtitle: "1 ч 48 мин", badge: "HD"),
                    Title(id: "city-lights", name: "Городские огни", subtitle: "35 мин · серия 7", badge: nil),
                    Title(id: "night-shift", name: "Ночная смена", subtitle: "52 мин · серия 1", badge: nil)
                ]
            ),
            Row(
                id: "popular",
                title: "Популярное",
                items: [
                    Title(id: "red-line", name: "Красная линия", subtitle: "2024", badge: "ТОП"),
                    Title(id: "house-by-sea", name: "Дом у моря", subtitle: "2023", badge: nil),
                    Title(id: "fifth-element", name: "Пятый элемент", subtitle: "2022", badge: nil),
                    Title(id: "seventh-sky", name: "Седьмое небо", subtitle: "2021", badge: nil)
                ]
            ),
            Row(
                id: "channels",
                title: "Телеканалы",
                items: [
                    Title(id: "omp-cinema", name: "OMP Кино", subtitle: "Прямой эфир", badge: nil),
                    Title(id: "omp-sport", name: "OMP Спорт", subtitle: "Прямой эфир", badge: nil),
                    Title(id: "omp-kids", name: "OMP Дети", subtitle: "Прямой эфир", badge: nil)
                ]
            )
        ]
    }
}
