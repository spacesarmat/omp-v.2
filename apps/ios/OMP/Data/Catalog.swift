import Foundation

/// Карточка контента. Общая модель для iPhone и iPad.
struct Title: Identifiable, Hashable {
    let id: String
    let name: String
    let subtitle: String
    let badge: String?
}

/// Ряд контента (горизонтальная лента).
struct Row: Identifiable, Hashable {
    let id: String
    let title: String
    let items: [Title]
}
