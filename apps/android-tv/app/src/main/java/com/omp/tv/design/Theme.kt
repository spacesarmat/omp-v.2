package com.omp.tv.design

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.text.font.FontWeight
import com.omp.design.tv.OmpTokens

/**
 * ТВ-тема: те же токены, что и на телефоне, но с платформенными значениями
 * (крупнее шрифты, больше отступы, толще фокусное кольцо).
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
            fontSize = OmpTokens.OmpFont.size2xl,
            fontWeight = FontWeight.Bold,
        ),
        titleMedium = base.titleMedium.copy(
            fontSize = OmpTokens.OmpFont.sizeLg,
            fontWeight = FontWeight.Medium,
        ),
        bodyMedium = base.bodyMedium.copy(fontSize = OmpTokens.OmpFont.sizeMd),
        labelSmall = base.labelSmall.copy(fontSize = OmpTokens.OmpFont.sizeSm),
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
