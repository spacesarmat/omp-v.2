import SwiftUI

/// Тема приложения из сгенерированных токенов.
///
/// Значения приходят из packages/design (тема mobile) — те же, что использует
/// Android-приложение. Правки дизайна делаются в JSON, а не в Swift-коде.
enum OmpTheme {
    static let background = Color(uiColor: OmpTokens.OmpColor.bg)
    static let surface = Color(uiColor: OmpTokens.OmpColor.surface)
    static let surfaceRaised = Color(uiColor: OmpTokens.OmpColor.surfaceRaised)
    static let text = Color(uiColor: OmpTokens.OmpColor.text)
    static let textMuted = Color(uiColor: OmpTokens.OmpColor.textMuted)
    static let accent = Color(uiColor: OmpTokens.OmpColor.accent)
    static let brand = Color(uiColor: OmpTokens.OmpColor.brand)
    static let border = Color(uiColor: OmpTokens.OmpColor.border)
}
