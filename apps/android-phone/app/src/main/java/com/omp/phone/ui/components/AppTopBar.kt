package com.omp.phone.ui.components

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.VerticalAlignment
import androidx.compose.foundation.layout.height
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
 * heading of the screen with an optional text-only back control;
 * on Android the system Back (BackHandler in AppShell) pops the details stack,
 * so the button appears only when the navigator can go back and iOS shows the
 * same state as a visible control.
 */
@Composable
fun AppTopBar(
    title: String,
    canGoBack: Boolean,
    scale: Float = 1f,
    modifier: Modifier = Modifier,
) {
    Row(
        modifier = modifier
            .fillMaxWidth()
            .height(OmpTokens.OmpSpace.s7 * scale),
        verticalAlignment = VerticalAlignment.Center,
    ) {
        Text(
            text = title,
            style = titleStyle(),
            color = OmpTokens.OmpColor.text,
            modifier = Modifier.padding(start = OmpTokens.OmpLayout.screenPadding * scale),
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )

        Box(modifier = Modifier.weight(1f))

        if (canGoBack) {
            Text(
                text = stringResource(R.string.nav_back),
                modifier = Modifier.padding(end = OmpTokens.OmpLayout.screenPadding * scale),
                style = metaStyle(),
                color = OmpTokens.OmpColor.textMuted,
            )
        }
    }
}
