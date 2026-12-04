package com.omp.phone.ui.components

/**
 * Startup splash mark: the OMP logo (rounded frame + film perforations + play
 * triangle) drawn with vector primitives from design tokens — Compose has no
 * SVG support and new dependencies are forbidden (docs/CONVENTIONS.md).
 * Same mark as brand/logo-mark.svg used on webOS/Tizen.
 */

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.unit.dp
import com.omp.design.mobile.OmpTokens

/**
 * [side] is the square side in DP units (callers pass e.g. 72f * scale). The
 * drawing keeps the source geometry: viewBox 36, frame inset 5.04..30.96 with
 * 2.52 stroke, perforations 2.16x1.8 at two rows, play triangle centered —
 * scaled by u = side/36.
 */
@Composable
fun OmpLogoMark(
    side: Float,
    modifier: Modifier = Modifier,
) {
    Canvas(modifier = modifier.size(side.dp)) {
        val u = side / 36f // one unit of the source viewBox

        // Frame: rounded rect inset 5.04..30.96 with 2.52 stroke, brand color.
        drawRoundRect(
            color = OmpTokens.OmpColor.brand,
            topLeft = Offset(5.04f * u, 7.92f * u),
            bottomRight = Offset(30.96f * u, 28.08f * u),
            cornerRadius = CornerRadius(3.6f * u),
            style = Stroke(width = 2.52f * u),
        )

        // Film perforations: 5 pills on the top row (y 10.44..12.24) and 5 on
        // the bottom row (y 23.76..25.56), x starts 8.28, step 4.32, w 2.16.
        for (row in floatArrayOf(10.44f, 23.76f)) {
            var x = 8.28f
            for (i in 0..4) {
                drawRoundRect(
                    color = OmpTokens.OmpColor.brand,
                    topLeft = Offset(x * u, row * u),
                    bottomRight = Offset((x + 2.16f) * u, (row + 1.8f) * u),
                    cornerRadius = CornerRadius(0.36f * u),
                )
                x += 4.32f
            }
        }

        // Play triangle: (15.84,14.76) -> (21.24,18) -> (15.84,21.24), text color.
        val tri = Path {
            moveTo(15.84f * u, 14.76f * u)
            lineTo(21.24f * u, 18f * u)
            lineTo(15.84f * u, 21.24f * u)
            close()
        }
        drawPath(tri, OmpTokens.OmpColor.text)
    }
}
