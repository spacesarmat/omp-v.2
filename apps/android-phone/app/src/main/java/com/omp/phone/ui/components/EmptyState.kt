package com.omp.phone.ui.components

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import com.omp.design.mobile.OmpTokens
import com.omp.phone.design.metaStyle
import com.omp.phone.design.titleStyle

/**
 * block for an empty list (no saved items, no search results) and, with
 * danger = true, for an error (title not available). heading + explanation +
 * optional action, so both states look like the same component.
 */
@Composable
fun EmptyState(
    title: String,
    description: String,
    scale: Float = 1f,
    modifier: Modifier = Modifier,
    danger: Boolean = false,
    actionLabel: String? = null,
    onAction: () -> Unit = {},
) {
    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(OmpTokens.OmpSpace.s3 * scale),
        verticalArrangement = Arrangement.spacedBy(OmpTokens.OmpSpace.s2 * scale),
    ) {
        Text(
            text = title,
            style = titleStyle(),
            color = if (danger) OmpTokens.OmpColor.danger else OmpTokens.OmpColor.text,
            maxLines = 1,
        )
        Text(
            text = description,
            style = metaStyle(),
            color = OmpTokens.OmpColor.textMuted,
        )
        if (actionLabel != null) {
            ActionButton(
                label = actionLabel,
                scale = scale,
                variant = ActionVariant.SECONDARY,
                onClick = onAction,
            )
        }
    }
}
