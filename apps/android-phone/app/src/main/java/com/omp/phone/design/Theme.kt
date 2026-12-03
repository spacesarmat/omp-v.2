package com.omp.phone.design

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.text.font.FontWeight
import com.omp.design.mobile.OmpTokens

/**
 * Тема приложения.
 *
 * Цвета и размеры берутся из сгенерированных токенов packages/design
 * (общая тема mobile — она же используется в iOS-приложении), поэтому правки
 * дизайна не затрагивают Kotlin-код экранов.
 */
private val OmpColors = darkColorScheme(
    primary = OmpTokens.OmpColor.brand,
    onPrimary = OmpTokens.OmpColor.text,
    secondary = OmpTokens.OmpColor.accent,
    onSecondary = OmpTokens.OmpColor.bg,
    background = OmpTokens.OmpColor.bg,
    onBackground = OmpTokens.OmpColor.text,
    surface = OmpTokens.OmpColor.surface,
    onSurface = OmpTokens.OmpColor.text,
    surfaceVariant = OmpTokens.OmpColor.surfaceRaised,
    onSurfaceVariant = OmpTokens.OmpColor.textMuted,
    outline = OmpTokens.OmpColor.border,
    error = OmpTokens.OmpColor.danger,
)

private fun ompTypography(): Typography {
    val base = Typography()
    return base.copy(
        headlineLarge = base.headlineLarge.copy(
            fontSize = OmpTokens.OmpFont.sizeXl,
            fontWeight = FontWeight.Bold,
        ),
        titleMedium = base.titleMedium.copy(
            fontSize = OmpTokens.OmpFont.sizeMd,
            fontWeight = FontWeight.Medium,
        ),
        bodyMedium = base.bodyMedium.copy(fontSize = OmpTokens.OmpFont.sizeSm),
        labelSmall = base.labelSmall.copy(fontSize = OmpTokens.OmpFont.sizeXs),
    )
}

@Composable
fun OmpTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = OmpColors,
        typography = ompTypography(),
        content = content,
    )
}
