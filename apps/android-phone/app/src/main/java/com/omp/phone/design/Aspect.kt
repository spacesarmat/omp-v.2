package com.omp.phone.design

import androidx.compose.ui.unit.Dp
import com.omp.design.mobile.OmpTokens

/**
 * Ratios for media blocks: screens never write proportions as literals.
 *
 * `posterRatio` follows the card tokens (mobile: 160x220 -> poster 2:3);
 * `bannerRatio` comes from layout.banner-ratio (16:9 hero/welcome banners).
 */
fun posterRatio(): Float =
    OmpTokens.OmpLayout.cardWidth.value / OmpTokens.OmpLayout.cardHeight.value

fun bannerRatio(): Float = OmpTokens.OmpLayout.bannerRatio

/**
 * Breakpoint for tablets (see docs/MOBILE_DESIGN.md): portrait width at or above
 * layout.content-max-width (theme mobile: 600dp). Content is capped at the same
 * token, so the breakpoint and the maximum content width are one value —
 * no literal 600 anywhere in Kotlin.
 */
fun isTabletWidth(width: Dp): Boolean = width >= OmpTokens.OmpLayout.contentMaxWidth

/** Density multiplier: phone 1, tablet layout.tablet-scale. */
fun tabletScaleFor(width: Dp): Float =
    if (isTabletWidth(width)) OmpTokens.OmpLayout.tabletScale else 1f
