package com.omp.tv.feature.home

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.focusable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.omp.design.tv.OmpTokens
import com.omp.tv.R
import com.omp.tv.data.Row
import com.omp.tv.data.Title

/**
 * Главный экран ТВ: 10-foot UI, навигация пультом.
 *
 * Ключевые отличия от телефона:
 *  - первый элемент получает фокус принудительно (иначе на ТВ нечего нажать);
 *  - фокус увеличивает карточку и рисует кольцо;
 *  - все размеры берутся из ТВ-темы токенов.
 */
@Composable
fun TvHomeScreen(rows: List<Row>, modifier: Modifier = Modifier) {
    val firstCard = remember { FocusRequester() }
    val listState = remember { LazyListState() }

    LazyColumn(
        state = listState,
        modifier = modifier
            .fillMaxSize()
            .background(OmpTokens.OmpColor.bg),
        contentPadding = PaddingValues(
            start = OmpTokens.OmpLayout.screenPadding,
            end = OmpTokens.OmpLayout.screenPadding,
            top = OmpTokens.OmpSpace.s6,
            bottom = OmpTokens.OmpSpace.s7,
        ),
        verticalArrangement = Arrangement.spacedBy(OmpTokens.OmpLayout.rowGap),
    ) {
        item {
            Text(
                text = stringResource(R.string.home_title),
                style = MaterialTheme.typography.headlineLarge,
                color = OmpTokens.OmpColor.text,
            )
        }

        itemsIndexed(rows) { index, row ->
            TvRow(
                row = row,
                firstFocus = if (index == 0) firstCard else null,
                listState = listState,
            )
        }
    }
}

@Composable
private fun TvRow(row: Row, firstFocus: FocusRequester?, listState: LazyListState) {
    Column(verticalArrangement = Arrangement.spacedBy(OmpTokens.OmpSpace.s2)) {
        Text(
            text = row.title,
            style = MaterialTheme.typography.titleMedium,
            color = OmpTokens.OmpColor.textMuted,
        )

        LazyRow(
            horizontalArrangement = Arrangement.spacedBy(OmpTokens.OmpSpace.s4),
            contentPadding = PaddingValues(vertical = OmpTokens.OmpSpace.s2),
        ) {
            itemsIndexed(row.items) { index, item ->
                TvCard(
                    item = item,
                    focusRequester = if (index == 0) firstFocus else null,
                    listState = listState,
                )
            }
        }
    }
}

@Composable
private fun TvCard(item: Title, focusRequester: FocusRequester?, listState: LazyListState) {
    var focused by remember { mutableStateOf(false) }

    LaunchedEffect(focusRequester) {
        if (focusRequester != null) {
            // This card is the initial-focus target. The effect only runs after this
            // card's own composition has been applied, so its focus modifier is
            // already attached -- unlike a request fired from a parent effect, which
            // can run before the nested LazyRow card node exists. Still verify the
            // vertical list is at the top before grabbing focus, so we never steal
            // focus when the list is restored mid-scroll.
            val atTop = listState.firstVisibleItemIndex == 0 &&
                listState.firstVisibleItemScrollOffset == 0
            if (atTop) {
                focusRequester.requestFocus()
            }
        }
    }
    val scale by animateFloatAsState(
        targetValue = if (focused) 1.08f else 1f,
        label = "tvCardScale",
    )

    val base = Modifier
        .width(OmpTokens.OmpLayout.cardWidth)
        .height(OmpTokens.OmpLayout.cardHeight)
        .graphicsLayer {
            scaleX = scale
            scaleY = scale
        }
        .onFocusChanged { state -> focused = state.isFocused }

    val withFocus = if (focusRequester != null) {
        base.focusRequester(focusRequester).focusable()
    } else {
        base.focusable()
    }

    Card(
        modifier = withFocus,
        shape = RoundedCornerShape(OmpTokens.OmpRadius.md),
        colors = CardDefaults.cardColors(containerColor = OmpTokens.OmpColor.surface),
        border = BorderStroke(
            width = if (focused) OmpTokens.OmpFocus.ringWidth else 1.dp,
            color = if (focused) OmpTokens.OmpColor.focus else OmpTokens.OmpColor.border,
        ),
    ) {
        Box(modifier = Modifier.fillMaxSize()) {
            Column(
                modifier = Modifier
                    .align(Alignment.BottomStart)
                    .padding(OmpTokens.OmpSpace.s3),
            ) {
                Text(
                    text = item.name,
                    style = MaterialTheme.typography.bodyMedium,
                    color = OmpTokens.OmpColor.text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = item.subtitle,
                    style = MaterialTheme.typography.labelSmall,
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
