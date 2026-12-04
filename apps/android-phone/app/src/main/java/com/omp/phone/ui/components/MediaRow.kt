package com.omp.phone.ui.components

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import com.omp.design.mobile.OmpTokens
import com.omp.phone.data.Row
import com.omp.phone.data.Title
import com.omp.phone.design.titleStyle

/**
 * section with a heading and a horizontally scrollable tape of cards;
 * card size comes from layout.card-* tokens, spacing from space.* tokens.
 */
@Composable
fun MediaRow(
    row: Row,
    scale: Float,
    modifier: Modifier = Modifier,
    onSelect: (Title) -> Unit = {},
) {
    Column(
        modifier = modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(OmpTokens.OmpSpace.s2 * scale),
    ) {
        Text(
            text = row.title,
            style = titleStyle(),
            color = OmpTokens.OmpColor.text,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )

        LazyRow(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(OmpTokens.OmpSpace.s3 * scale),
        ) {
            items(row.items) { item ->
                MediaCard(
                    item = item,
                    scale = scale,
                    modifier = Modifier.width(OmpTokens.OmpLayout.cardWidth * scale),
                    onSelect = onSelect,
                )
            }
        }
    }
}
