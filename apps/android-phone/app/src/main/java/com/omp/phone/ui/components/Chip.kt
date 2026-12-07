package com.omp.phone.ui.components

import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import com.omp.design.mobile.OmpTokens
import com.omp.phone.design.metaStyle

/**
 * genre filter chip with a selected / unselected look; tapping toggles the
 * selection in the screen, the chip itself only draws state.
 */
@Composable
fun Chip(
    label: String,
    selected: Boolean,
    scale: Float = 1f,
    modifier: Modifier = Modifier,
    onToggle: () -> Unit = {},
) {
    val fillColor =
        if (selected) OmpTokens.OmpColor.accent else OmpTokens.OmpColor.surfaceRaised
    val contentColor =
        if (selected) OmpTokens.OmpColor.bg else OmpTokens.OmpColor.text

    Surface(
        modifier = modifier
            .height(OmpTokens.OmpSpace.s7 * scale)
            .toggleable(value = selected, role = Role.Checkbox, onValueChange = { onToggle() }),
        color = fillColor,
        shape = RoundedCornerShape(OmpTokens.OmpRadius.sm),
    ) {
        Text(
            text = label,
            modifier = Modifier.padding(
                horizontal = OmpTokens.OmpSpace.s3 * scale,
                vertical = OmpTokens.OmpSpace.s1 * scale,
            ),
            style = metaStyle(),
            color = contentColor,
        )
    }
}
