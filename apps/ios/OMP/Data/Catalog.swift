import Foundation
import UIKit

/// Content card. Shared model for iPhone and iPad.
///
/// Fields beyond id/name/subtitle/badge carry defaults, so existing Home code keeps
/// compiling; details/library screens use the rest (see docs/tasks/mobile-template.md
/// section 3.4 — the same shape as data/Catalog.kt on Android).
struct Title: Identifiable, Hashable {
    let id: String
    let name: String
    let subtitle: String
    let badge: String?
    let year: String?
    let genre: String?
    let rating: String?
    let description: String
    let isSeries: Bool
    /// True for the demo copy of a title that left the catalog (kept in saved data only).
    let missingFromCatalog: Bool


    /// Full initializer used by the catalog.
    init(
        id: String,
        name: String,
        subtitle: String,
        badge: String? = nil,
        year: String? = nil,
        genre: String? = nil,
        rating: String? = nil,
        description: String = "",
        isSeries: Bool = false,
        missingFromCatalog: Bool = false
    ) {
        self.id = id
        self.name = name
        self.subtitle = subtitle
        self.badge = badge
        self.year = year
        self.genre = genre
        self.rating = rating
        self.description = description
        self.isSeries = isSeries
        self.missingFromCatalog = missingFromCatalog
    }

    /// Short initializer for the rows that only show poster + texts (Home, search).
    convenience init(id: String, name: String, subtitle: String, badge: String? = nil) {
        self.init(id: id, name: name, subtitle: subtitle, badge: badge)
    }

    /// Poster proportions from tokens: 2:3 by default (cardWidth/cardHeight).
    static var posterRatio: CGFloat {
        OmpTokens.OmpLayout.cardWidth / OmpTokens.OmpLayout.cardHeight
    }

    /// Hero/banner ratio from layout.banner-ratio (16:9).
    static var bannerRatio: CGFloat {
        OmpTokens.OmpLayout.bannerRatio
    }
}

/// Row of content (horizontal tape).
struct Row: Identifiable, Hashable {
    let id: String
    let title: String
    let items: [Title]
}

