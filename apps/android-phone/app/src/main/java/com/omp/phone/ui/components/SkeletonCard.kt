package com.omp.phone.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import com.omp.design.mobile.OmpTokens
import com.omp.phone.design.bannerRatio
import com.omp.phone.design.posterRatio

/**
 * placeholder shown while a poster is not loaded: no images, no animation, and
 * the same box (tokens only) as the real card, so nothing jumps on load.
 */
@Composable
fun SkeletonCard(
    modifier: Modifier = Modifier,
    scale: Float = 1f,
    wide: Boolean = false,
) {
    val ratio = if (wide) bannerRatio() else posterRatio()

    Surface(
        modifier = modifier.aspectRatio(ratio),
        color = OmpTokens.OmpColor.surface,
        shape = RoundedCornerShape(OmpTokens.OmpRadius.md),
    ) {
        Box(
            modifier = Modifier.fillMaxSize().padding(OmpTokens.OmpSpace.s3 * scale),
            contentAlignment = Alignment.Center,
        ) {
            Column(
                modifier = Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(OmpTokens.OmpSpace.s2 * scale),
            ) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth(0.6f)
                        .height(OmpTokens.OmpSpace.s1)
                        .background(OmpTokens.OmpColor.border),
                )
                Box(
                    modifier = Modifier
                        .fillMaxWidth(0.4f)
                        .height(OmpTokens.OmpSpace.s1)
                        .background(OmpTokens.OmpColor.border),
                )
            }
        }
    }
}
