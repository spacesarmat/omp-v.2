package com.omp.phone.ui.components

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.VerticalAlignment
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import com.omp.design.mobile.OmpTokens
import com.omp.phone.R
import com.omp.phone.design.metaStyle
import com.omp.phone.design.titleStyle

/**
 * heading of a section with an optional counter and an optional action;
 * used by every screen above lists and grids.
 */
@Composable
fun SectionHeader(
    title: String,
    scale: Float,
    modifier: Modifier = Modifier,
    counter: Int? = null,
    actionLabel: String? = null,
    onAction: () -> Unit = {},
) {
    Row(
        modifier = modifier.fillMaxWidth(),
        verticalAlignment = VerticalAlignment.Center,
    ) {
        Text(
            text = title,
            style = titleStyle(),
            color = OmpTokens.OmpColor.text,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )

        if (counter != null) {
            Text(
                text = stringResource(R.string.section_counter, counter),
                modifier = Modifier.padding(start = OmpTokens.OmpSpace.s3 * scale),
                style = metaStyle(),
                color = OmpTokens.OmpColor.textMuted,
            )
        }

        // the heading line takes the remaining width, the action stays at the end
        Box(modifier = Modifier.weight(1f))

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
