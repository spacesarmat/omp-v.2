package com.omp.phone.design

import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import com.omp.design.mobile.OmpTokens

/**
 * Styles for the mobile template.
 *
 * Components and screens never use Material's default typography: sizes and
 * weights come from design tokens (theme mobile), so Android and iOS match.
 *
 * The token line heights (OmpFont.lineTight / lineNormal) are applied by the
 * theme's typography, not per style: TextStyle in this Compose version takes
 * span/paragraph style rather than fontSize/fontWeight/lineHeight in its
 * constructor, so styles derive from a base style with copy().
 */
fun headlineStyle(): TextStyle =
    TextStyle().copy(
        fontSize = OmpTokens.OmpFont.sizeXl,
        fontWeight = FontWeight.Bold,
    )

fun titleStyle(): TextStyle =
    TextStyle().copy(
        fontSize = OmpTokens.OmpFont.sizeLg,
        fontWeight = FontWeight.Medium,
    )

fun bodyStyle(): TextStyle =
    TextStyle().copy(
        fontSize = OmpTokens.OmpFont.sizeMd,
        fontWeight = FontWeight.Normal,
    )

/** Styles for card subtitles, meta lines and badges. */
fun metaStyle(): TextStyle =
    TextStyle().copy(
        fontSize = OmpTokens.OmpFont.sizeSm,
        fontWeight = FontWeight.Medium,
    )

fun labelStyle(): TextStyle =
    TextStyle().copy(
        fontSize = OmpTokens.OmpFont.sizeXs,
        fontWeight = FontWeight.Normal,
    )
