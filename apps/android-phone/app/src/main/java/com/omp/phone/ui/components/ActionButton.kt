package com.omp.phone.ui.components

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import com.omp.design.mobile.OmpTokens
import com.omp.phone.design.metaStyle

/** visual role of an action: primary is the main action, secondary a support one */
enum class ActionVariant {
    PRIMARY,
    SECONDARY,
}

/**
 * action button (details screen: watch / save; home and details: load).
 *
 * height comes from space.s7 (mobile theme: 48), so the touch target is met
 * without a literal size.
 */
@Composable
fun ActionButton(
    label: String,
    scale: Float = 1f,
    modifier: Modifier = Modifier,
    variant: ActionVariant = ActionVariant.PRIMARY,
    enabled: Boolean = true,
    onClick: () -> Unit = {},
) {
    val fillColor =
        if (variant == ActionVariant.PRIMARY) OmpTokens.OmpColor.accent else OmpTokens.OmpColor.surfaceRaised
    val contentColor =
        if (variant == ActionVariant.PRIMARY) OmpTokens.OmpColor.bg else OmpTokens.OmpColor.text

    Surface(
        modifier = modifier
            .height(OmpTokens.OmpSpace.s7 * scale)
            .clickable(enabled = enabled, onClick = onClick),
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
