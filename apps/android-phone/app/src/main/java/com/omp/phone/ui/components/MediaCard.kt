package com.omp.phone.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.style.TextOverflow
import com.omp.design.mobile.OmpTokens
import com.omp.phone.data.Title
import com.omp.phone.design.bannerRatio
import com.omp.phone.design.labelStyle
import com.omp.phone.design.metaStyle
import com.omp.phone.design.posterRatio
import com.omp.phone.design.titleStyle

/**
 * media card: gradient poster (no images in the template), initials placeholder,
 * name, subtitle, badge; tap -> callback.
 *
 * size is given by the caller modifier (fixed card width in a carousel, full
 * column width in a grid); proportions always come from tokens, so the card is
 * 2:3 by default and 16:9 when wide.
 */
@Composable
fun MediaCard(
    item: Title,
    modifier: Modifier = Modifier,
    scale: Float = 1f,
    wide: Boolean = false,
    onSelect: (Title) -> Unit = {},
) {
    val ratio = if (wide) bannerRatio() else posterRatio()

    Surface(
        modifier = modifier.aspectRatio(ratio),
        color = OmpTokens.OmpColor.surface,
        shape = RoundedCornerShape(OmpTokens.OmpRadius.md),
    ) {
        Box(modifier = Modifier.fillMaxSize().clickable(onClick = { onSelect(item) })) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(
                        Brush.linearGradient(
                            listOf(OmpTokens.OmpColor.surfaceRaised, OmpTokens.OmpColor.surface),
                        ),
                    ),
            )

        // placeholder poster: initials of the name (no icon/image assets)
            Text(
                text = initialsOf(item.name),
                modifier = Modifier
                    .align(Alignment.TopStart)
                    .padding(OmpTokens.OmpSpace.s3 * scale),
                style = titleStyle(),
                color = OmpTokens.OmpColor.border,
                maxLines = 1,
            )

        // dark gradient at the bottom, so card texts stay legible
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(
                        Brush.verticalGradient(
                            listOf(Color.Transparent, Color.Transparent, OmpTokens.OmpColor.overlay),
                        ),
                    ),
            )

            Column(
                modifier = Modifier
                    .align(Alignment.BottomStart)
                    .padding(OmpTokens.OmpSpace.s3 * scale),
            ) {
                Text(
                    text = item.name,
                    style = metaStyle(),
                    color = OmpTokens.OmpColor.text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = item.subtitle,
                    style = labelStyle(),
                    color = OmpTokens.OmpColor.textMuted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            val badge = item.badge
            if (badge != null) {
                Surface(
                    modifier = Modifier
                        .align(Alignment.TopEnd)
                        .padding(OmpTokens.OmpSpace.s2 * scale),
                    color = OmpTokens.OmpColor.accent,
                    shape = RoundedCornerShape(OmpTokens.OmpRadius.sm),
                ) {
                    Text(
                        text = badge,
                        modifier = Modifier.padding(
                            horizontal = OmpTokens.OmpSpace.s2,
                            vertical = OmpTokens.OmpSpace.s0,
                        ),
                        style = labelStyle(),
                        color = OmpTokens.OmpColor.bg,
                    )
                }
            }
        }
    }
}

/** initials (up to two letters) - placeholder for posters */
private fun initialsOf(name: String): String =
    name.split(' ').take(2).map { word -> word.take(1) }.reduce("", (a: String, b: String) -> a + b)
