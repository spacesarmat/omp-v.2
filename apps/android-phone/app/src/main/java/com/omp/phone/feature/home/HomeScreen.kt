package com.omp.phone.feature.home

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.omp.design.phone.OmpTokens
import com.omp.phone.R
import com.omp.phone.data.Row
import com.omp.phone.data.Title

/**
 * Главный экран телефона: вертикальный список рядов, горизонтальная прокрутка
 * внутри ряда. Ввод — касание, поэтому карточки крупные и без фокуса.
 */
@Composable
fun HomeScreen(rows: List<Row>, modifier: Modifier = Modifier) {
    LazyColumn(
        modifier = modifier.fillMaxSize(),
        contentPadding = PaddingValues(
            start = OmpTokens.OmpLayout.screenPadding,
            end = OmpTokens.OmpLayout.screenPadding,
            top = OmpTokens.OmpSpace.s5,
            bottom = OmpTokens.OmpSpace.s6,
        ),
        verticalArrangement = Arrangement.spacedBy(OmpTokens.OmpLayout.rowGap),
    ) {
        item {
            Column {
                Text(
                    text = stringResource(R.string.home_title),
                    style = MaterialTheme.typography.headlineLarge,
                )
                Text(
                    text = stringResource(R.string.home_subtitle),
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }

        items(rows) { row ->
            ContentRow(row)
        }
    }
}

@Composable
private fun ContentRow(row: Row) {
    Column(verticalArrangement = Arrangement.spacedBy(OmpTokens.OmpSpace.s2)) {
        Text(text = row.title, style = MaterialTheme.typography.titleMedium)

        LazyRow(horizontalArrangement = Arrangement.spacedBy(OmpTokens.OmpSpace.s3)) {
            items(row.items) { item ->
                TitleCard(item)
            }
        }
    }
}

@Composable
private fun TitleCard(item: Title) {
    Card(
        modifier = Modifier
            .width(OmpTokens.OmpLayout.cardWidth)
            .height(OmpTokens.OmpLayout.cardHeight),
        shape = RoundedCornerShape(OmpTokens.OmpRadius.md),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
    ) {
        Box(modifier = Modifier.fillMaxSize()) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(
                        Brush.linearGradient(
                            listOf(OmpTokens.OmpColor.surfaceRaised, OmpTokens.OmpColor.surface),
                        ),
                    ),
            )

            Column(
                modifier = Modifier
                    .align(Alignment.BottomStart)
                    .padding(OmpTokens.OmpSpace.s3),
            ) {
                Text(
                    text = item.name,
                    style = MaterialTheme.typography.bodyMedium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = item.subtitle,
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            val badge = item.badge
            if (badge != null) {
                Surface(
                    modifier = Modifier
                        .align(Alignment.TopEnd)
                        .padding(OmpTokens.OmpSpace.s2),
                    color = OmpTokens.OmpColor.accent,
                    shape = RoundedCornerShape(OmpTokens.OmpRadius.sm),
                ) {
                    Text(
                        text = badge,
                        modifier = Modifier.padding(
                            horizontal = OmpTokens.OmpSpace.s2,
                            vertical = 2.dp,
                        ),
                        style = MaterialTheme.typography.labelSmall,
                        color = OmpTokens.OmpColor.bg,
                    )
                }
            }
        }
    }
}
