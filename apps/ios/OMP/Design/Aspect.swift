import SwiftUI

/// Aspect helpers for media blocks: screens never write proportions or breakpoints
/// as literals (mirrors design/Aspect.kt on Android).

/// Poster ratio from card tokens (mobile theme: 160x220).
func posterRatio() -> CGFloat {
    OmpTokens.OmpLayout.cardWidth / OmpTokens.OmpLayout.cardHeight
}

/// Banner/hero ratio from layout.banner-ratio (16:9). The token stores height/width
/// (0.5625 = 9/16), but SwiftUI's aspectRatio expects width/height, so invert it.
func bannerRatio() -> CGFloat {
    1 / OmpTokens.OmpLayout.bannerRatio
}

/// Tablet breakpoint: portrait width at or above layout.content-max-width, so the
/// breakpoint and the maximum content width are one token — no literal 600 anywhere.
func isTabletWidth(_ width: CGFloat) -> Bool {
    width >= OmpTokens.OmpLayout.contentMaxWidth
}

/// Density multiplier: phone 1, tablet layout.tabletScale.
func tabletScaleFor(_ width: CGFloat) -> CGFloat {
    isTabletWidth(width) ? OmpTokens.OmpLayout.tabletScale : 1
}
