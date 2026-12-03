package com.omp.phone.design

import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import com.omp.design.mobile.OmpTokens

/**
 * Styles for the mobile template.
 *
 * Components and screens never use Material's default typography: sizes and
 * weights come from design tokens (theme mobile), so Android and iOS match.
 */
fun headlineStyle(): TextStyle = TextStyle(
    fontSize = OmpTokens.OmpFont.sizeXl,
    fontWeight = FontWeight.Bold,
    lineHeight = OmpTokens.OmpFont.lineTight,
)

fun titleStyle(): TextStyle = TextStyle(
    fontSize = OmpTokens.OmpFont.sizeLg,
    fontWeight = FontWeight.Medium,
    lineHeight = OmpTokens.OmpFont.lineTight,
)

fun bodyStyle(): TextStyle = TextStyle(
    fontSize = OmpTokens.OmpFont.sizeMd,
    fontWeight = FontWeight.Regular,
    lineHeight = OmpTokens.OmpFont.lineNormal,
)

/** Styles for card subtitles, meta lines and badges. */
fun metaStyle(): TextStyle = TextStyle(
    fontSize = OmpTokens.OmpFont.sizeSm,
    fontWeight = FontWeight.Medium,
    lineHeight = OmpTokens.OmpFont.lineNormal,
)

fun labelStyle(): TextStyle = TextStyle(
    fontSize = OmpTokens.OmpFont.sizeXs,
    fontWeight = FontWeight.Regular,
    lineHeight = OmpTokens.OmpFont.lineNormal,
)
