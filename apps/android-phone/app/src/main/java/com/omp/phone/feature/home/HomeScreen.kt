package com.omp.phone.feature.home

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import com.omp.design.mobile.OmpTokens
import com.omp.phone.R
import com.omp.phone.core.Navigator
import com.omp.phone.data.Row
import com.omp.phone.design.tabletScaleFor
import com.omp.phone.ui.components.EmptyState
import com.omp.phone.ui.components.MediaCard
import com.omp.phone.ui.components.MediaRow
import com.omp.phone.ui.components.SectionHeader
import com.omp.phone.ui.components.SkeletonCard

@Composable
fun HomeScreen(
    rows: List<Row>,
    navigator: Navigator,
    modifier: Modifier = Modifier,
) {
    BoxWithConstraints(modifier = modifier.fillMaxSize()) {
        val scale = tabletScaleFor(maxWidth)
        val ready = remember { mutableStateOf(false) }
        val hero = rows.firstOrNull()?.items?.firstOrNull()

        Column(
            modifier = Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .padding(
                    horizontal = OmpTokens.OmpLayout.screenPadding * scale,
                    vertical = OmpTokens.OmpSpace.s5 * scale,
                ),
            verticalArrangement = Arrangement.spacedBy(OmpTokens.OmpLayout.rowGap * scale),
        ) {
            if (hero != null && ready.value) {
                MediaCard(
                    item = hero,
                    wide = true,
                    scale = scale,
                    modifier = Modifier.fillMaxWidth(),
                    onSelect = { target -> navigator.open("details", target.id) },
                )
            } else {
                SkeletonCard(
                    wide = true,
                    scale = scale,
                    modifier = Modifier.fillMaxWidth(),
                )
            }

            SectionHeader(
                title = stringResource(R.string.home_section),
                scale = scale,
                actionLabel = stringResource(R.string.action_load),
                onAction = { ready.value = true },
            )

            if (!ready.value) {
                LazyRow(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(OmpTokens.OmpSpace.s3 * scale),
                ) {
                    items(3) {
                        SkeletonCard(
                            scale = scale,
                            modifier = Modifier.width(OmpTokens.OmpLayout.cardWidth * scale),
                        )
                    }
                }
            } else {
                for (row in rows) {
                    if (row.items.isEmpty()) {
                        EmptyState(
                            title = row.title,
                            description = stringResource(R.string.home_error_live),
                            danger = true,
                            scale = scale,
                        )
                    } else {
                        MediaRow(
                            row = row,
                            scale = scale,
                            onSelect = { item -> navigator.open("details", item.id) },
                        )
                    }
                }
            }
        }
    }
}

