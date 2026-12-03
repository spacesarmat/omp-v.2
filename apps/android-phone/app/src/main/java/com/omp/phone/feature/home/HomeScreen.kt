package com.omp.phone.feature.home

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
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
import com.omp.design.mobile.OmpTokens
import com.omp.phone.R
import com.omp.phone.data.Row
import com.omp.phone.data.Title

/**
 * Главный экран телефона и планшета.
 *
 * Общий мобильный шаблон (тот же, что в iOS-приложении): заголовок, вертикальный
 * список рядов, горизонтальная прокрутка карточек. На планшете (ширина >= 600dp)
 * шаблон не меняется — масштабируются отступы и карточки на OmpLayout.tabletScale.
 */
@Composable
fun HomeScreen(rows: List<Row>, modifier: Modifier = Modifier) {
    BoxWithConstraints(modifier = modifier.fillMaxSize()) {
        val scale = if (maxWidth >= 600.dp) OmpTokens.OmpLayout.tabletScale else 1f
        HomeContent(rows = rows, scale = scale, modifier = Modifier.fillMaxSize())
    }
}

@Composable
private fun HomeContent(rows: List<Row>, scale: Float, modifier: Modifier) {
    LazyColumn(
        modifier = modifier,
        contentPadding = PaddingValues(
            start = OmpTokens.OmpLayout.screenPadding * scale,
            end = OmpTokens.OmpLayout.screenPadding * scale,
            top = OmpTokens.OmpSpace.s5 * scale,
            bottom = OmpTokens.OmpSpace.s6 * scale,
        ),
        verticalArrangement = Arrangement.spacedBy(OmpTokens.OmpLayout.rowGap * scale),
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
            ContentRow(row = row, scale = scale)
        }
    }
}

@Composable
private fun ContentRow(row: Row, scale: Float) {
    Column(verticalArrangement = Arrangement.spacedBy(OmpTokens.OmpSpace.s2 * scale)) {
        Text(text = row.title, style = MaterialTheme.typography.titleMedium)

        LazyRow(horizontalArrangement = Arrangement.spacedBy(OmpTokens.OmpSpace.s3)) {
            items(row.items) { item ->
                TitleCard(item = item, scale = scale)
            }
        }
    }
}

@Composable
private fun TitleCard(item: Title, scale: Float) {
    Card(
        modifier = Modifier
            .width(OmpTokens.OmpLayout.cardWidth * scale)
            .height(OmpTokens.OmpLayout.cardHeight * scale),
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
                    .padding(OmpTokens.OmpSpace.s3 * scale),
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
                        .padding(OmpTokens.OmpSpace.s2 * scale),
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
